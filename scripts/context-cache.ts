import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'

const wikiOrigin = 'https://outline-wiki.pitamai.com'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const content = z.object({
  revision: z.number().int().nonnegative(), text: z.string().max(512 * 1024),
})
const snapshot = content.extend({
  sha256: z.string(), checkedAt: z.iso.datetime(), etag: z.string().optional(),
})
const locks = new Map<string, Promise<void>>()

async function withCacheLock<T>(path: string, action: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(path), { recursive: true })
  const prior = locks.get(path) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  const queued = prior.then(() => current)
  locks.set(path, queued)
  await prior
  const lockPath = path + '.lock'
  const deadline = Date.now() + 15000
  let descriptor: number | undefined
  try {
    while (descriptor === undefined) {
      try { descriptor = openSync(lockPath, 'wx', 0o600) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        try {
          const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number }
          let alive = true
          if (Number.isInteger(lock.pid)) {
            try { process.kill(lock.pid!, 0) } catch (processError) {
              if ((processError as NodeJS.ErrnoException).code === 'ESRCH') alive = false
            }
          } else if (Date.now() - statSync(lockPath).mtimeMs > 30000) alive = false
          if (!alive) {
            unlinkSync(lockPath)
            continue
          }
        } catch (lockError) {
          if ((lockError as NodeJS.ErrnoException).code === 'ENOENT') continue
          if ((lockError as NodeJS.ErrnoException).code !== 'SyntaxError' && Date.now() >= deadline) throw error
        }
        if (Date.now() >= deadline) throw error
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    writeFileSync(descriptor, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }))
    return await action()
  } finally {
    if (descriptor !== undefined) {
      closeSync(descriptor)
      unlinkSync(lockPath)
    }
    release()
    if (locks.get(path) === queued) locks.delete(path)
  }
}

export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

export function cacheStatus(root: string, url: string) {
  const path = join(root, 'originals', hash(url) + '.json')
  try {
    const data = readJson(path)
    if (data === undefined) return { state: 'missing' as const, path }
    const record = snapshot.parse(data)
    if (hash(record.text) !== record.sha256) throw new Error('SHA-256')
    const { revision, sha256, checkedAt, etag } = record
    return { state: 'cached_unconfirmed' as const, path, revision, sha256, checkedAt, etag }
  } catch {
    return { state: 'invalid' as const, path }
  }
}

export async function syncDocument(root: string, url: string, token: string, request = fetch) {
  const source = new URL(url)
  if (source.origin !== wikiOrigin || !/^\/doc\/[\w-]+$/.test(source.pathname)) {
    throw new Error('Outlineの文書URLが不正です')
  }
  const path = join(root, 'originals', hash(url) + '.json')
  return withCacheLock(path, async () => {
    const previous = cacheStatus(root, url)
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
    }
    if (previous.etag) headers['If-None-Match'] = previous.etag
    const response = await request(wikiOrigin + '/api/documents.info', {
      method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ id: source.pathname.slice('/doc/'.length) }),
    })
    const checkedAt = new Date().toISOString()
    if (response.status === 304 && previous.state === 'cached_unconfirmed') {
      writeJson(previous.path, { ...snapshot.parse(readJson(previous.path)), checkedAt })
      return 'unchanged'
    }
    if (!response.ok) throw new Error(`Outline HTTP ${response.status}`)
    const data = z.object({ data: content }).parse(await response.json()).data
    const sha256 = hash(data.text)
    if (previous.revision !== undefined && data.revision < previous.revision) {
      throw new Error('Outlineが保存済みより古いリビジョンを返しました')
    }
    writeJson(previous.path, { ...data, sha256, checkedAt, etag: response.headers.get('etag') ?? undefined })
    return previous.revision === data.revision && previous.sha256 === sha256 ? 'unchanged' : 'updated'
  })
}
