import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

export type OcrConfig = {
  repoRoot: string
  python: string
  device: 'auto' | 'cpu' | 'cuda'
  altoXsd: string
  xlinkXsd: string
  perPageTimeoutMs: number
  graceMs: number
  maxOutputBytes: number
  batchSize: number
}

// src/ocr/config.ts からリポジトリルートを求める（pnpm filter 実行時の cwd に依存しない）
export function repoRootDir() {
  return fileURLToPath(new URL('../../../../', import.meta.url))
}

export function getOcrConfig(overrides: Partial<OcrConfig> = {}): OcrConfig {
  const repoRoot = overrides.repoRoot ?? process.env.SISO_OCR_REPO_ROOT ?? repoRootDir()
  const venvPython = process.platform === 'win32'
    ? join(repoRoot, '.data', 'ocr-env', 'Scripts', 'python.exe')
    : join(repoRoot, '.data', 'ocr-env', 'bin', 'python')
  const requested = overrides.device ?? (process.env.SISO_OCR_DEVICE as OcrConfig['device'] | undefined) ?? 'auto'
  return {
    repoRoot,
    python: overrides.python ?? process.env.SISO_OCR_PYTHON
      ?? (existsSync(venvPython) ? venvPython : 'python'),
    device: requested === 'cpu' || requested === 'cuda' ? requested : 'auto',
    altoXsd: overrides.altoXsd ?? process.env.SISO_ALTO_XSD ?? join(repoRoot, '.data', 'xsd', 'alto-4-4.xsd'),
    xlinkXsd: overrides.xlinkXsd ?? process.env.SISO_XLINK_XSD ?? join(repoRoot, '.data', 'xsd', 'xlink.xsd'),
    perPageTimeoutMs: overrides.perPageTimeoutMs ?? Number(process.env.SISO_OCR_PAGE_TIMEOUT_MS ?? 180_000),
    graceMs: overrides.graceMs ?? 2000,
    maxOutputBytes: overrides.maxOutputBytes ?? 1024 * 1024,
    batchSize: overrides.batchSize ?? 12,
  }
}
