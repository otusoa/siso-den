// 機能4: OCR実行の開始時（partA）・実行中（partB）の権限喪失で成果が確定しないことの検証。
// 実行（リポジトリ直下）:
//   partA: node --env-file=.env test/ocr-permission-loss.mjs partA （Worker停止中に実行。スクリプトがWorkerを起動・停止する）
//   partB: 先に pnpm worker:ocr を起動しておき、node --env-file=.env test/ocr-permission-loss.mjs partB
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mode = process.argv[2]
assert.ok(mode === 'partA' || mode === 'partB', 'partA または partB を指定してください')
const base = process.env.SISO_TEST_BASE_URL ?? 'http://127.0.0.1:5173'
const psql = (sql) => execFileSync('docker', [
  'exec', 'siso-den-product-db-postgres-1', 'psql', '-U', 'siso_admin', '-d', 'siso', '-t', '-A', '-c', sql,
], { encoding: 'utf8' }).trim()

const tempDir = mkdtempSync(join(tmpdir(), 'siso-perm-test-'))
let workerChild

try {
  // 検証用の1ページPNGを許可済みPDFから描画する（APIの画像入力経路も兼ねる）
  const python = process.env.SISO_OCR_PYTHON ?? '.data/ocr-env/Scripts/python.exe'
  execFileSync(python, [
    'lib/ocr_pipeline.py', 'render-pdf',
    '--pdf', process.env.SISO_TEST_PDF ?? 'sources/佐野 - 1930 - 神理教々祖御日誌 2.pdf',
    '--pages', '17', '--out-dir', tempDir,
  ], { stdio: 'ignore' })

  const login = await fetch(`${base}/api/auth/sign-in/username`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ username: process.env.SISO_INITIAL_OWNER_USERNAME, password: process.env.SISO_INITIAL_OWNER_PASSWORD }),
  })
  assert.equal(login.status, 200)
  const cookie = (login.headers.getSetCookie?.() ?? []).map((v) => v.split(';')[0]).join('; ')

  async function api(path, init = {}) {
    const headers = { ...(init.headers ?? {}), cookie }
    const res = await fetch(base + path, { ...init, headers })
    return { status: res.status, body: await res.json() }
  }
  const postJson = (path, data) => api(path, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(data),
  })

  const src = await postJson('/api/sources', { title: `OCR権限検証-${mode}-${Date.now()}（一時）`, visibility: 'member' })
  assert.equal(src.status, 201)
  const sourceId = src.body.id
  const { readFileSync } = await import('node:fs')
  const png = readFileSync(join(tempDir, 'page_0017.png'))
  const form = new FormData()
  form.append('file', new Blob([png], { type: 'image/png' }), 'page_0017.png')
  form.append('version', '1')
  const upRes = await fetch(`${base}/api/sources/${sourceId}/originals`, { method: 'POST', headers: { cookie }, body: form })
  assert.equal(upRes.status, 201)
  const originalFileId = (await upRes.json()).id

  const created = await postJson(`/api/sources/${sourceId}/runs`, { kind: 'ocr', inputVersion: 1, originalFileId })
  assert.equal(created.status, 201)
  const runId = created.body.id
  const ownerId = created.body.createdBy

  try {
    if (mode === 'partB') {
      for (let i = 0; i < 60; i++) {
        const r = await api(`/api/runs/${runId}`)
        if (r.body.status === 'running') break
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      psql(`update siso.auth_user set role = 'member' where id = '${ownerId}'`)
      const deadline = Date.now() + 120_000
      let last
      while (Date.now() < deadline) {
        last = await api(`/api/runs/${runId}`)
        if (!['pending', 'running'].includes(last.body.status)) break
        await new Promise((resolve) => setTimeout(resolve, 1500))
      }
      assert.equal(last.body.status, 'failed')
      assert.equal(psql(`select result from siso.runs where id = '${runId}'`), 'permission_revoked')
      const art = await api(`/api/sources/${sourceId}/artifacts`)
      assert.equal(art.body.artifacts.filter((a) => a.runId === runId).length, 0)
      console.log('partB 成功: 実行中の権限喪失で permission_revoked・成果0件')
    } else {
      psql(`update siso.auth_user set role = 'member' where id = '${ownerId}'`)
      workerChild = spawn(process.execPath, ['apps/server/src/worker/index.ts'], {
        env: {
          ...process.env,
          SISO_WORKER_TASK_DATABASE_URL: process.env.SISO_DATABASE_URL,
          SISO_WORKER_DATABASE_URL: process.env.SISO_WORKER_DATABASE_URL
            ?? 'postgresql://siso_migrator:siso_migrator_local@127.0.0.1:55433/siso',
          SISO_WORKER_APPLY_MIGRATIONS: 'false',
        },
        stdio: 'ignore',
        windowsHide: true,
      })
      const deadline = Date.now() + 90_000
      let last
      while (Date.now() < deadline) {
        last = await api(`/api/runs/${runId}`)
        if (last.body && !['pending', 'running'].includes(last.body.status)) break
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      assert.equal(last.body.status, 'failed', JSON.stringify(last.body))
      assert.equal(psql(`select result from siso.runs where id = '${runId}'`), 'permission_denied')
      const art = await api(`/api/sources/${sourceId}/artifacts`)
      assert.equal(art.body.artifacts.filter((a) => a.runId === runId).length, 0)
      console.log('partA 成功: 開始時の権限喪失で permission_denied・成果0件')
    }
  } finally {
    psql(`update siso.auth_user set role = 'owner' where id = '${ownerId}'`)
    assert.equal(psql(`select role from siso.auth_user where id = '${ownerId}'`), 'owner')
    if (workerChild?.pid) {
      try { execFileSync('taskkill', ['/pid', String(workerChild.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* POSIXでは kill にフォールバック */ try { process.kill(workerChild.pid, 'SIGTERM') } catch { /* ignore */ } }
    }
  }
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}
