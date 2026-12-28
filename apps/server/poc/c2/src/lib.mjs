import { Pool } from 'pg'
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { execSync } from 'node:child_process'

export const REPO_IN_CONTAINER = '/mnt/host/c/Users/otuso/pull-request/siso-den'
export const EXPECTED_DB = 'siso_c2_poc'
export const DUMMY_SECRET = process.env.C2_DUMMY_BEARER || 'c2-dummy-bearer-not-a-real-key'

export function makePools() {
  // 接続先が専用DBコンテナ・専用DB名以外だった場合は即座に停止するFail-Closedガード
  const urls = [process.env.C2_ADMIN_DB_URL, process.env.C2_APP_DB_URL]
  for (const raw of urls) {
    if (!raw) throw new Error('C2 DB接続URLが未設定')
    const u = new URL(raw)
    if (u.hostname !== EXPECTED_DB_HOST || u.pathname !== `/${EXPECTED_DB}`) {
      throw new Error(`PoC専用DB以外への接続を拒否: host=${u.hostname} db=${u.pathname}`)
    }
  }
  return {
    admin: new Pool({ connectionString: urls[0], max: 12, connectionTimeoutMillis: 4000 }),
    app: new Pool({ connectionString: urls[1], max: 16, connectionTimeoutMillis: 4000 }),
  }
}
const EXPECTED_DB_HOST = process.env.C2_DB_HOST || 'db'

export async function assertPoolIdentity(pool, expectedUser) {
  const { rows } = await pool.query('select current_database() as db, current_user as usr, inet_server_addr()::text as server_ip')
  const row = rows[0]
  if (row.db !== EXPECTED_DB || row.usr !== expectedUser) {
    throw new Error(`DB識別子不一致: ${JSON.stringify(row)}`)
  }
  return row
}

export function sha256Hex(value) {
  return (value && Buffer.isBuffer(value) ? createHashNode(value) : createHashNode(value)).toString()
}
import { createHash } from 'node:crypto'
function createHashNode(value) {
  return createHash('sha256').update(value).digest('hex')
}

export async function saveEvidence(stage, data) {
  const payload = {
    stage,
    recordedAt: new Date().toISOString(),
    ...data,
  }
  writeFileSync(`/evidence/${stage}.json`, JSON.stringify(payload, null, 2), 'utf8')
  return payload
}

export function readEvidence(stage) {
  const p = `/evidence/${stage}.json`
  if (!existsSync(p)) throw new Error(`先行Stageの証跡がありません: ${stage}`)
  return JSON.parse(readFileSync(p, 'utf8'))
}

export function writeDoc(name, content) {
  writeFileSync(`/poc-docs/${name}`, content, 'utf8')
}

export async function runNamedTests(name, cases) {
  const results = []
  for (const tc of cases) {
    const started = Date.now()
    console.error(`[case:start] ${tc.name}`)
    try {
      const detail = await tc.run()
      results.push({ name: tc.name, status: 'pass', ms: Date.now() - started, detail: detail ?? null })
    } catch (err) {
      results.push({ name: tc.name, status: 'fail', ms: Date.now() - started, error: err?.message || String(err) })
    }
    console.error(`[case:end] ${tc.name} (${Date.now() - started}ms)`)
  }
  const failed = results.filter((r) => r.status === 'fail')
  return {
    suite: name,
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    status: failed.length === 0 ? 'pass' : 'fail',
    results,
  }
}

export async function stubControl(path, method = 'GET', body) {
  const res = await fetch(`${process.env.C2_STUB_ORIGIN}${path}`, {
    method,
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`stub control失敗 ${path}: ${res.status}`)
  return res.json()
}

export async function gitSnapshot() {
  const git = (cmd) => execSync(`git ${cmd}`, { cwd: process.env.HOST_REPO || '/repo-git', encoding: 'utf8' }).trim()
  return git
}
