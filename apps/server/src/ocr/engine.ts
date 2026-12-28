import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { access, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import type { OcrConfig } from './config.ts'
import { runOcrSubprocess } from './subprocess.ts'

// 結果コードは機械判読用文字列に限定し、ファイルパスや標準エラー出力を混ぜない（LOG秘匿化・INT-E）
export class OcrProcessingError extends Error {
  readonly code: string
  readonly outcome: 'failed' | 'unknown'

  constructor(code: string, outcome: 'failed' | 'unknown') {
    super(code)
    this.code = code
    this.outcome = outcome
  }
}

export type EngineInfo = {
  engineVersion: string
  models: Record<string, { filename: string, sha256: string, localFileVerified: boolean }>
  altoXsdSha256: string
  xlinkXsdSha256: string
}

export type OcrPageResult = {
  page: number
  vertical: boolean
  width: number
  height: number
  lineCount: number
  text: string
  renderScale: number | null
  rawXml: string
  rawSha256: string
  altoXml: string
  altoSha256: string
}

export type OcrExecutionOutput = {
  device: 'cpu' | 'cuda'
  info: EngineInfo
  pages: OcrPageResult[]
}

export type OriginalInput = {
  id: string
  filePath: string
  mimeType: string
  filename: string
  sha256: string
  size: number
}

const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export async function hashFileSha256(filePath: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

const scriptPath = (config: OcrConfig) => join(config.repoRoot, 'lib', 'ocr_pipeline.py')

async function runJsonScript<T>(
  args: string[], config: OcrConfig, workDir: string, signal: AbortSignal | undefined,
  timeoutMs: number, failureCode: string, failureOutcome: 'failed' | 'unknown' = 'failed',
): Promise<T> {
  const result = await runOcrSubprocess(config.python, [scriptPath(config), ...args], {
    cwd: workDir, signal, timeoutMs, graceMs: config.graceMs, maxOutputBytes: 4 * 1024 * 1024,
  })
  if (result.status !== 'succeeded') {
    if (result.status === 'cancelled' || signal?.aborted) throw new OcrProcessingError('interrupted', 'unknown')
    throw new OcrProcessingError(result.status === 'timeout' || result.status === 'output_limit' ? 'ocr_timeout' : failureCode, failureOutcome)
  }
  try {
    return JSON.parse(result.stdout.trim()) as T
  } catch {
    throw new OcrProcessingError(failureCode, failureOutcome)
  }
}

export async function pdfPageCount(pdfPath: string, config: OcrConfig, signal?: AbortSignal): Promise<number> {
  const data = await runJsonScript<{ pageCount: number }>(
    ['pdf-count', '--pdf', pdfPath], config, tmpdir(), signal, 60_000, 'pdf_read_failed',
  )
  if (!Number.isInteger(data.pageCount) || data.pageCount < 1) throw new OcrProcessingError('pdf_read_failed', 'failed')
  return data.pageCount
}

let cachedDevice: { key: string, value: 'cpu' | 'cuda' } | undefined
let cachedInfo: EngineInfo | undefined

async function resolveDevice(config: OcrConfig, signal?: AbortSignal): Promise<'cpu' | 'cuda'> {
  if (config.device === 'cpu' || config.device === 'cuda') return config.device
  const key = config.python
  if (cachedDevice?.key === key) return cachedDevice.value
  // lib/ocr.py の auto 判定に倣い、ocr-gpu 配下の onnxruntime を優先して CUDA の有無を確認する
  const probe = [
    'import sys',
    'from pathlib import Path',
    'gpu = Path(sys.prefix).parent / "ocr-gpu"',
    'if gpu.is_dir(): sys.path.insert(0, str(gpu))',
    'import onnxruntime as ort',
    'print("cuda" if "CUDAExecutionProvider" in ort.get_available_providers() else "cpu")',
  ].join('\n')
  const result = await runOcrSubprocess(config.python, ['-c', probe], {
    cwd: tmpdir(), signal, timeoutMs: 30_000, graceMs: config.graceMs, maxOutputBytes: 64 * 1024,
  })
  const value = result.status === 'succeeded' && result.stdout.trim().endsWith('cuda') ? 'cuda' : 'cpu'
  cachedDevice = { key, value }
  return value
}

async function getEngineInfo(config: OcrConfig, signal?: AbortSignal): Promise<EngineInfo> {
  if (cachedInfo) return cachedInfo
  cachedInfo = await runJsonScript<EngineInfo>(['models'], config, tmpdir(), signal, 60_000, 'model_info_failed', 'unknown')
  return cachedInfo
}

type RenderedPage = { page: number, image: string, stem: string, renderScale: number }
type AltoSummaryPage = {
  page: number, vertical: boolean, width: number, height: number, lineCount: number, text: string,
  file: string, sha256: string, renderScale: number | null,
}

const imageExtension = (mimeType: string, filename: string) => {
  const fromName = extname(filename).toLowerCase()
  if (['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff', '.bmp'].includes(fromName)) return fromName
  const known: Record<string, string> = { 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/tiff': '.tiff' }
  return known[mimeType] ?? '.png'
}

// 許可を得た原典の範囲だけを一時ディレクトリで処理し、生出力XMLとALTO 4.4 XMLを作る。
// DBにはここでは触れず、成果の確定は呼び出し側（Worker Task）の同一トランザクションで行う。
export async function executeOcr(
  input: OriginalInput,
  pageRange: { from?: number | null, to?: number | null },
  workDir: string,
  config: OcrConfig,
  signal?: AbortSignal,
  onProgress?: (processedPages: number, totalPages: number) => void | Promise<void>,
): Promise<OcrExecutionOutput> {
  const checkAborted = () => {
    if (signal?.aborted) throw new OcrProcessingError('interrupted', 'unknown')
  }
  checkAborted()

  // 原典の不変性と入力同一性の確認（サイズとSHA-256）
  const actualSha256 = await hashFileSha256(input.filePath)
  if (actualSha256 !== input.sha256) throw new OcrProcessingError('original_hash_mismatch', 'failed')

  const isPdf = input.mimeType === 'application/pdf' || input.filename.toLowerCase().endsWith('.pdf')
  let targetPages: number[]
  if (isPdf) {
    const total = await pdfPageCount(input.filePath, config, signal)
    if (pageRange.from != null && pageRange.to != null) {
      if (pageRange.from < 1 || pageRange.to > total || pageRange.from > pageRange.to) {
        throw new OcrProcessingError('invalid_page_range', 'failed')
      }
      targetPages = Array.from({ length: pageRange.to - pageRange.from + 1 }, (_, i) => pageRange.from! + i)
    } else {
      targetPages = Array.from({ length: total }, (_, i) => i + 1)
    }
  } else if (input.mimeType.startsWith('image/')) {
    if ((pageRange.from != null && pageRange.from !== 1) || (pageRange.to != null && pageRange.to !== 1)) {
      throw new OcrProcessingError('invalid_page_range', 'failed')
    }
    targetPages = [1]
  } else {
    throw new OcrProcessingError('unsupported_original_type', 'failed')
  }

  await onProgress?.(0, targetPages.length)
  const device = await resolveDevice(config, signal)
  const info = await getEngineInfo(config, signal)
  checkAborted()

  const pages: OcrPageResult[] = []
  for (let offset = 0; offset < targetPages.length; offset += config.batchSize) {
    checkAborted()
    const batch = targetPages.slice(offset, offset + config.batchSize)
    const batchDir = join(workDir, `batch-${Math.floor(offset / config.batchSize)}`)
    const inDir = join(batchDir, 'in')
    const rawDir = join(batchDir, 'raw')
    const altoDir = join(batchDir, 'alto')
    await mkdir(inDir, { recursive: true })

    let mapping: { stem: string, page: number, renderScale: number }[]
    if (isPdf) {
      const rendered = await runJsonScript<{ pages: RenderedPage[] }>(
        ['render-pdf', '--pdf', input.filePath, '--pages', ...batch.map(String), '--out-dir', inDir],
        config, batchDir, signal, Math.max(60_000, batch.length * 15_000), 'pdf_render_failed',
      )
      mapping = rendered.pages.map((item) => ({ stem: item.stem, page: item.page, renderScale: item.renderScale }))
    } else {
      const filename = `page_0001${imageExtension(input.mimeType, input.filename)}`
      await copyFile(input.filePath, join(inDir, filename))
      mapping = [{ stem: basename(filename, extname(filename)), page: 1, renderScale: 1 }]
    }

    // シェルを介さず、cwd には空の作業ディレクトリを使う（lib/ocr.py と engine 内の ocr.py の混線防止）
    const command = device === 'cuda' ? config.python : ndlocrBin(config.python)
    const args = device === 'cuda'
      ? ['-P', join(config.repoRoot, 'lib', 'ocr_worker.py'), '--device', 'cuda', '--sourcedir', inDir, '--output', rawDir]
      : ['--device', 'cpu', '--sourcedir', inDir, '--output', rawDir]
    const engineResult = await runOcrSubprocess(command, args, {
      cwd: batchDir,
      signal,
      timeoutMs: Math.max(config.perPageTimeoutMs, batch.length * config.perPageTimeoutMs),
      graceMs: config.graceMs,
      maxOutputBytes: 4 * 1024 * 1024,
    })
    if (engineResult.status === 'cancelled' || signal?.aborted) throw new OcrProcessingError('interrupted', 'unknown')
    if (engineResult.status !== 'succeeded') {
      throw new OcrProcessingError(engineResult.status === 'timeout' || engineResult.status === 'output_limit' ? 'ocr_timeout' : 'ocr_engine_failed', 'failed')
    }

    // 生出力が全ページ分そろっていることを確認してから ALTO 変換する
    try {
      await Promise.all(mapping.map((item) => access(join(rawDir, `${item.stem}.xml`))))
    } catch {
      throw new OcrProcessingError('artifact_verification_failed', 'unknown')
    }

    const mappingFile = join(batchDir, 'mapping.json')
    await writeFile(mappingFile, JSON.stringify(mapping), 'utf8')
    const converted = await runJsonScript<{ pages: AltoSummaryPage[] }>([
      'to-alto', '--dir', rawDir, '--mapping-file', mappingFile,
      '--alto-xsd', config.altoXsd, '--xlink-xsd', config.xlinkXsd, '--out-dir', altoDir,
    ], config, batchDir, signal, 120_000, 'artifact_verification_failed', 'unknown')

    if (converted.pages.length !== mapping.length) throw new OcrProcessingError('artifact_verification_failed', 'unknown')
    for (let i = 0; i < converted.pages.length; i++) {
      const summary = converted.pages[i]!
      if (summary.page !== mapping[i]!.page) throw new OcrProcessingError('artifact_verification_failed', 'unknown')
      const altoXml = await readFile(join(altoDir, summary.file), 'utf8')
      if (sha256Hex(Buffer.from(altoXml, 'utf8')) !== summary.sha256) {
        throw new OcrProcessingError('artifact_verification_failed', 'unknown')
      }
      const rawXml = await readFile(join(rawDir, `${mapping[i]!.stem}.xml`), 'utf8')
      pages.push({
        page: summary.page,
        vertical: summary.vertical,
        width: summary.width,
        height: summary.height,
        lineCount: summary.lineCount,
        text: summary.text,
        renderScale: summary.renderScale,
        rawXml,
        rawSha256: sha256Hex(Buffer.from(rawXml, 'utf8')),
        altoXml,
        altoSha256: summary.sha256,
      })
    }
    // バッチ内の全ページの生出力・ALTO検証が終わった時点の実ページ数を報告する
    await onProgress?.(pages.length, targetPages.length)
  }

  return { device, info, pages }
}

function ndlocrBin(python: string) {
  const name = process.platform === 'win32' ? 'ndlocr-lite.exe' : 'ndlocr-lite'
  const sibling = join(dirname(python), name)
  return existsSync(sibling) ? sibling : 'ndlocr-lite'
}
