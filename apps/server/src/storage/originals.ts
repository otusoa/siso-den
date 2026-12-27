import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

// T05実績 (poc/storage/originals.ts) の製品への昇格。
// ステージング→検証→ファイル確定→DB参照確定の順を保証し、既存の確定ファイルは上書きしない。
export type ManifestEntry = { id: string; size: number; sha256: string }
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

export async function readVerifiedOriginal(root: string, entry: ManifestEntry) {
  const bytes = await readFile(originalPath(root, entry.id))
  if (!matches(bytes, entry)) throw new Error('原典の整合性エラー')
  return bytes
}

export async function stageOriginal(root: string, bytes: Uint8Array): Promise<ManifestEntry> {
  const id = randomUUID()
  const entry = { id, size: bytes.length, sha256: hash(bytes) }
  await mkdir(join(root, 'staging'), { recursive: true })
  await writeFile(stagingPath(root, id), bytes, { flag: 'wx', flush: true })
  return entry
}

export async function publishOriginal(root: string, entry: ManifestEntry) {
  const staged = stagingPath(root, entry.id)
  if (!matches(await readFile(staged), entry)) throw new Error('一時ファイルの整合性エラー')
  await mkdir(join(root, 'originals'), { recursive: true })
  // 同じファイルシステム上で、既存の確定ファイルを上書きせずに名前を追加する。
  await link(staged, originalPath(root, entry.id))
  await unlink(staged)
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
