import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

// T05実績 (poc/storage/originals.ts) の製品への昇格。
// ステージング→検証→ファイル確定→DB参照確定の順を保証し、既存の確定ファイルは上書きしない。
export type ManifestEntry = { id: string; size: number; sha256: string }
export class OriginalIntegrityError extends Error {}
const identifier = z.uuid()
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export function originalPath(root: string, id: string) {
  return join(root, 'originals', identifier.parse(id))
}

export function stagingPath(root: string, id: string) {
  return join(root, 'staging', identifier.parse(id))
}

function matches(bytes: Uint8Array, entry: ManifestEntry) {
  return bytes.length === entry.size && hash(bytes) === entry.sha256
}

export async function openVerifiedOriginal(root: string, entry: ManifestEntry) {
  const file = await open(originalPath(root, entry.id), 'r')
  try {
    // 検証と配信で同じファイルを使い、検証前には本文を返さない。
    const info = await file.stat()
    if (!info.isFile() || info.size !== entry.size) throw new OriginalIntegrityError('原典の整合性エラー')
    const digest = createHash('sha256')
    const buffer = Buffer.alloc(64 * 1024)
    let position = 0
    while (position < entry.size) {
      const length = Math.min(buffer.length, entry.size - position)
      const { bytesRead } = await file.read(buffer, 0, length, position)
      if (!bytesRead) throw new OriginalIntegrityError('原典の整合性エラー')
      digest.update(buffer.subarray(0, bytesRead))
      position += bytesRead
    }
    if (digest.digest('hex') !== entry.sha256 || (await file.stat()).size !== entry.size) {
      throw new OriginalIntegrityError('原典の整合性エラー')
    }
    const stream = file.createReadStream({ start: 0 })
    const chunks = stream[Symbol.asyncIterator]()
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await chunks.next()
        if (done) controller.close()
        else controller.enqueue(value)
      },
      cancel() {
        stream.destroy()
      },
    })
  } catch (cause) {
    await file.close()
    throw cause
  }
}

export async function stageOriginal(root: string, bytes: Uint8Array): Promise<ManifestEntry> {
  const id = randomUUID()
  const entry = { id, size: bytes.length, sha256: hash(bytes) }
  await mkdir(join(root, 'staging'), { recursive: true })
  const path = stagingPath(root, id)
  const file = await open(path, 'wx')
  try {
    try {
      await file.writeFile(bytes)
      await file.sync()
    } finally {
      await file.close()
    }
  } catch (error) {
    await discardStagedOriginal(root, entry)
    throw error
  }
  return entry
}

export async function publishOriginal(root: string, entry: ManifestEntry) {
  const staged = stagingPath(root, entry.id)
  if (!matches(await readFile(staged), entry)) throw new OriginalIntegrityError('一時ファイルの整合性エラー')
  await mkdir(join(root, 'originals'), { recursive: true })
  // 同じファイルシステム上で、既存の確定ファイルを上書きせずに名前を追加する。
  await link(staged, originalPath(root, entry.id))
}

export async function discardStagedOriginal(root: string, entry: ManifestEntry) {
  await unlinkIfPresent(stagingPath(root, entry.id))
}

export async function discardPublishedOriginal(root: string, entry: ManifestEntry) {
  await unlinkIfPresent(originalPath(root, entry.id))
}

async function unlinkIfPresent(path: string) {
  try {
    await unlink(path)
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}

function isMissing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function list(path: string) {
  try {
    return (await readdir(path)).sort()
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
}

export async function inspectOriginals(root: string, entries: ManifestEntry[]) {
  const expected = new Set(entries.map(({ id }) => id))
  const staged = await list(join(root, 'staging'))
  const orphaned = (await list(join(root, 'originals'))).filter((id) => !expected.has(id))
  const missing: string[] = []
  const corrupt: string[] = []
  for (const entry of entries) {
    try {
      const bytes = await readFile(originalPath(root, entry.id))
      if (!matches(bytes, entry)) corrupt.push(entry.id)
    } catch (error) {
      if (!isMissing(error)) throw error
      missing.push(entry.id)
    }
  }
  return { staged, orphaned, missing, corrupt }
}
