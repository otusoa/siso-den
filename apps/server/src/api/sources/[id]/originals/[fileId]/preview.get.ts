import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { z } from 'zod'
import { authorizeSourceReader, readError, revisionNumber, sourceNotFound } from '../../../../../auth/source-reader'
import { originalFiles, sources } from '../../../../../db/schema'
import { getOcrConfig } from '../../../../../ocr/config.ts'
import { hashFileSha256 } from '../../../../../ocr/engine.ts'
import { runOcrSubprocess } from '../../../../../ocr/subprocess.ts'
import { originalPath } from '../../../../../storage/originals'

const INLINE_IMAGE_MIMES: Record<string, string> = {
  'image/png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/webp': 'image/webp',
}

const headers = (contentType: string, length: number) => ({
  'content-type': contentType,
  'content-length': String(length),
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'",
})

// 原典のページプレビュー GET /api/sources/:id/originals/:fileId/preview?page=<N>（機能5・承認済み案b）
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  const sourceId = revisionNumber(event.context.params?.id)
  const fileId = z.uuid().safeParse(event.context.params?.fileId)
  if (!sourceId || !fileId.success) return sourceNotFound()

  const url = new URL(event.req.url)
  const page = revisionNumber(url.searchParams.get('page') ?? '1')
  if (!page) return readError('INVALID_PAGE', 'ページ番号は1以上の整数で指定してください', 400)
  const storageRoot = process.env.SISO_STORAGE_ROOT
  if (!storageRoot) return readError('NOT_CONFIGURED', 'サーバー設定が不足しています', 503)

  const [original] = await reader.db.select({
    id: originalFiles.id,
    size: originalFiles.size,
    sha256: originalFiles.sha256,
    mimeType: originalFiles.mimeType,
    filename: originalFiles.filename,
  }).from(originalFiles).innerJoin(sources, eq(sources.id, originalFiles.sourceId))
    .where(and(eq(sources.id, sourceId), eq(originalFiles.id, fileId.data), reader.canRead))
  if (!original) return sourceNotFound()

  const filePath = originalPath(storageRoot, original.id)
  // 配信前に原典の完全性を確認する（破損・欠損原典をプレビューに出さない）
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size !== original.size || (await hashFileSha256(filePath)) !== original.sha256) {
      return readError('ORIGINAL_UNAVAILABLE', '原典ファイルの整合性を確認できませんでした', 503)
    }
  } catch {
    return readError('ORIGINAL_UNAVAILABLE', '原典ファイルを確認できませんでした', 503)
  }

  const isPdf = original.mimeType === 'application/pdf' || original.filename.toLowerCase().endsWith('.pdf')
  if (isPdf) {
    let workDir: string | undefined
    try {
      workDir = await mkdtemp(join(tmpdir(), 'siso-preview-'))
      const outDir = join(workDir, 'out')
      const config = getOcrConfig()
      const result = await runOcrSubprocess(config.python, [
        join(config.repoRoot, 'lib', 'ocr_pipeline.py'), 'render-pdf',
        '--pdf', filePath, '--pages', String(page), '--out-dir', outDir,
      ], { cwd: workDir, timeoutMs: 60_000, graceMs: config.graceMs, maxOutputBytes: 1024 * 1024 })
      if (result.status !== 'succeeded') {
        return readError('INVALID_PAGE', '指定されたページは原典の範囲外です', 400)
      }
      const png = await readFile(join(outDir, `page_${String(page).padStart(4, '0')}.png`))
      return new Response(new Uint8Array(png), { headers: headers('image/png', png.length) })
    } catch {
      return readError('ORIGINAL_UNAVAILABLE', '原典ページの画像を生成できませんでした', 503)
    } finally {
      if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  const mime = INLINE_IMAGE_MIMES[original.mimeType]
  if (!mime || (page !== 1)) {
    return readError('UNSUPPORTED_PREVIEW', 'この原典形式はページ画像として表示できません', 400)
  }
  const bytes = await readFile(filePath)
  return new Response(new Uint8Array(bytes), { headers: headers(mime, bytes.length) })
})
