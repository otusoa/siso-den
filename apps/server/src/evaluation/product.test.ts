import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import type { EvaluationRunDetailDto } from '@siso-den/shared'
import { setTimeout as delay } from 'node:timers/promises'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { makeWorkerUtils, run, type Task } from 'graphile-worker'
import { Pool } from 'pg'
import { getOcrConfig } from '../ocr/config.ts'
import { hashFileSha256 } from '../ocr/engine.ts'
import { discardStagedOriginal, publishOriginal, stageOriginal } from '../storage/originals.ts'
import { createEvaluationTask, type EvaluationMockBoundary } from '../worker/evaluation-task.ts'
import { createLocalEvaluationMock, isLocalEvaluationMockEnabled } from '../worker/evaluation-mock.ts'
import { C1_EVALUATION_BUDGET_LABEL } from './budget.ts'
import { readEvaluation } from './results.ts'
import { failureCodeFromRun } from './dto.ts'
import { recordEvaluationReview } from './service.ts'
import type { Database } from '../auth/auth.ts'

test('評価確認はロック後に史料または操作権限を失った場合に追記しない', async () => {
  const actor = { id: 'researcher', role: 'researcher', stopped: false }
  const found = { id: randomUUID(), source_id: 1, output_version: 1, visibility: 'member' }
  for (const [source, user] of [
    [undefined, actor],
    [{ visibility: 'owner' }, actor],
    [{ visibility: 'member' }, { ...actor, role: 'member' }],
    [{ visibility: 'member' }, { ...actor, stopped: true }],
    [{ visibility: 'member' }, undefined],
  ]) {
    const records = [found, source, user]
    const db = {
      transaction: (operation: (tx: unknown) => unknown) => operation({
        execute: () => {
          assert.ok(records.length, '権限喪失後に書き込みへ進んだ')
          return { rows: [records.shift()].filter(Boolean) }
        },
      }),
    } as unknown as Database
    await assert.rejects(recordEvaluationReview(db, {
      actor,
      artifactId: found.id,
      review: { regionId: 'r1', findingId: 'f1', judgment: 'held', evidence: '原典を確認中' },
    }), { code: 'FORBIDDEN' })
    assert.equal(records.length, 0)
  }
})

// DB未接続の環境でも実行できる所見正規化・既定モックの単体検証
test('所見の範囲外rectのreportedRect分離・異常所見の拒否・既定モックの照合', async () => {
  const geometry = [{ id: 'r1', rect: [20, 20, 80, 30] as [number, number, number, number], lineId: 'line_1', text: '葛字' }]
  const mixed = JSON.stringify([{
    regionId: 'r1', state: 'evaluated',
    findings: [
      { id: 'ok', kind: 'issue', issue: 'substitution', evidence: '正常な所見', rect: [20, 20, 40, 30] },
      { id: 'far', kind: 'unreadable', evidence: '範囲外の申告位置', rect: [990, 990, 12, 12] },
    ],
  }])
  const evaluated = readEvaluation(mixed, geometry)
  assert.equal(evaluated[0].state, 'evaluated')
  assert.equal(evaluated[0].findings.length, 2)
  assert.deepEqual(evaluated[0].findings[0].rect, [20, 20, 40, 30])
  assert.equal(evaluated[0].findings[1].rect, undefined)
  assert.deepEqual(evaluated[0].findings[1].reportedRect, [990, 990, 12, 12])
  // 範囲外へ退避した後も、判読不能所見への候補付与などの契約違反は領域を invalid_response にする
  const invalidFindings = JSON.stringify([{ regionId: 'r1', state: 'evaluated', findings: [{ id: 'bad', kind: 'unreadable', evidence: 'x', candidates: ['字'] }] }])
  assert.equal(readEvaluation(invalidFindings, geometry)[0].state, 'invalid_response')

  // 既定モック: 同一プロセス内の完了結果を reconcile で復元し、未完了の transferId は lost
  const localMock = createLocalEvaluationMock()
  const called = await localMock.call(JSON.stringify({ regions: [{ id: 'r1' }] }), 'transfer-1')
  const reconciled = await localMock.reconcile('transfer-1')
  assert.deepEqual(reconciled, called)
  assert.equal(await localMock.reconcile('missing-transfer'), 'lost')
})

// ローカルモックのFail-Closedスイッチ（DB不要の単体検証）
test('ローカルモックは SISO_EVALUATION_MOCK_ENABLED=true の完全一致時だけ送信を許可する', async () => {
  const previous = process.env.SISO_EVALUATION_MOCK_ENABLED
  try {
    for (const value of [undefined, '', 'false', 'TRUE', '1', 'yes']) {
      if (value === undefined) delete process.env.SISO_EVALUATION_MOCK_ENABLED
      else process.env.SISO_EVALUATION_MOCK_ENABLED = value
      assert.equal(isLocalEvaluationMockEnabled(), false)
      const localMock = createLocalEvaluationMock()
      assert.equal(await localMock.maySend({ provider: 'local-evaluation-mock@v1', purpose: 'ocr_evaluate', payload: '{}' }), false)
    }
    process.env.SISO_EVALUATION_MOCK_ENABLED = 'true'
    assert.equal(isLocalEvaluationMockEnabled(), true)
    assert.equal(await createLocalEvaluationMock().maySend({ provider: 'local-evaluation-mock@v1', purpose: 'ocr_evaluate', payload: '{}' }), 'local-mock-v1')
  } finally {
    if (previous === undefined) delete process.env.SISO_EVALUATION_MOCK_ENABLED
    else process.env.SISO_EVALUATION_MOCK_ENABLED = previous
  }
})

const adminUrl = process.env.SISO_QA07_DB_URL
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const webRoot = fileURLToPath(new URL('../../../web', import.meta.url))
const migrationsFolder = fileURLToPath(new URL('../db/migrations', import.meta.url))

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

const jsonHeaders = (origin: string, cookie?: string) => ({
  'content-type': 'application/json',
  origin,
  ...(cookie ? { cookie } : {}),
})

// 実DB・実Nitro HTTP・実Graphile Workerで、原典/ALTOからの入力生成からAPI取得・校訂境界までを検証する。
// 指定専用DB（ローカルかつDB名 siso_qa07 始まり）以外では絶対に実行しない。
test('OCR-QA-07 製品統合 E2E', { skip: !adminUrl, timeout: 480_000 }, async (t) => {
  const parsedUrl = new URL(adminUrl!)
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(parsedUrl.hostname), 'localhost専用DBのみ許可')
  assert.match(parsedUrl.pathname, /^\/siso_qa07[a-z0-9_]*$/, '専用DB名 siso_qa07* のみ許可')
  assert.ok(!parsedUrl.search, '接続先クエリ文字列は指定しない')

  const adminPool = new Pool({ connectionString: adminUrl, max: 6 })
  const tempDirs: string[] = []
  const storageRoot = await mkdtemp(join(tmpdir(), 'siso-qa07-storage-'))
  tempDirs.push(storageRoot)
  let viteProcess: ReturnType<typeof spawn> | undefined
  let workerRunner: Awaited<ReturnType<typeof run>> | undefined

  t.after(async () => {
    await workerRunner?.stop().catch(() => {})
    await adminPool.end().catch(() => {})
    if (viteProcess?.pid) {
      if (process.platform === 'win32') {
        try { execFileSync('taskkill', ['/PID', String(viteProcess.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* 終了済み */ }
      } else viteProcess.kill('SIGKILL')
    }
    for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {})
  })

  // 専用DBのスキーマ初期化（空に近い状態からマイグレーションを適用）
  await adminPool.query('drop schema if exists siso cascade; drop schema if exists graphile_worker cascade; drop schema if exists drizzle cascade;')
  await adminPool.query(`
    do $$ begin
      if not exists (select from pg_roles where rolname = 'siso_app') then create role siso_app nologin; end if;
      if not exists (select from pg_roles where rolname = 'siso_qa07_login') then
        create role siso_qa07_login login password 'siso_qa07_local';
      end if;
    end $$;
    alter role siso_qa07_login with login password 'siso_qa07_local';
    grant siso_app to siso_qa07_login;
  `)
  await migrate(drizzle(adminPool), { migrationsFolder })
  const workerUtils = await makeWorkerUtils({ connectionString: adminUrl, schema: 'graphile_worker' })
  await workerUtils.migrate()
  await workerUtils.release()
  await adminPool.query(await readFile(new URL('../db/permissions.sql', import.meta.url), 'utf8'))
  await adminPool.query(await readFile(new URL('../db/register-ocr-job.sql', import.meta.url), 'utf8'))

  const roleUrl = new URL(adminUrl!)
  roleUrl.username = 'siso_qa07_login'
  roleUrl.password = 'siso_qa07_local'
  const restrictedAppPool = new Pool({ connectionString: `${roleUrl.toString()}?options=${encodeURIComponent('-c role=siso_app')}`, max: 4 })
  t.after(() => restrictedAppPool.end())
  const privilege = (await restrictedAppPool.query(
    `select current_user as role, has_schema_privilege(current_user, 'graphile_worker', 'USAGE') as queue_access,
            has_column_privilege(current_user, 'siso.artifacts', 'body', 'UPDATE') as body_update`,
  )).rows[0]
  assert.deepEqual(privilege, { role: 'siso_app', queue_access: false, body_update: false })

  // 検証用の合成PDF・生XML・ALTO（製品OCRと同じ描画倍率・XSD変換を使用。外部送信なし）
  const fixtureScript = join(storageRoot, 'make_fixture.py')
  await writeFile(fixtureScript, `
import sys, json
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from hashlib import sha256
from io import BytesIO
from contextlib import closing
import pypdfium2 as pdfium
from PIL import Image, ImageDraw
from ocr_alto import convert_bytes, schema_from_files
out = Path(sys.argv[2])
img = Image.new('RGB', (300, 400), 'white')
d = ImageDraw.Draw(img)
d.rectangle((20, 20, 99, 49), fill='black')
d.rectangle((20, 80, 120, 110), fill='gray')
buf = BytesIO()
img.save(buf, format='PDF', resolution=300)
with closing(pdfium.PdfDocument(buf.getvalue())) as pdf:
    with closing(pdfium.PdfDocument(buf.getvalue())) as duplicate:
        pdf.import_pages(duplicate, [0])
    with closing(pdf[1]) as rotated:
        rotated.set_rotation(90)
    pdf.save(out / 'fixture.pdf')
exif = Image.Exif()
exif[274] = 6
img.save(out / 'oriented.jpg', exif=exif)
schema = schema_from_files(Path(sys.argv[3]) / 'alto-4-4.xsd', Path(sys.argv[3]) / 'xlink.xsd')
with closing(pdfium.PdfDocument(str(out / 'fixture.pdf'))) as pdf:
    p = pdf[0]
    size = p.get_size()
    scale = min(300 / 72, 4000 / max(size))
    with closing(p.render(scale=scale)) as bm:
        rendered = bm.to_pil().convert('RGB')
    w, h = rendered.size
    p.close()
    with closing(pdf[1]) as rotated:
        with closing(rotated.render(scale=scale)) as bm:
            rotated_w, rotated_h = bm.to_pil().size
raw = ('<OCRDATASET><PAGE WIDTH="%d" HEIGHT="%d">'
       '<LINE X="20" Y="20" WIDTH="80" HEIGHT="30" ORDER="1" STRING="葛字"/>'
       '<LINE X="20" Y="80" WIDTH="100" HEIGHT="30" ORDER="2" STRING="神理"/>'
       '</PAGE></OCRDATASET>') % (w, h)
raw_b = raw.encode()
alto_b, _ = convert_bytes(raw_b, 1, True, schema)
alto = alto_b.decode()
raw2 = raw.replace('WIDTH="%d" HEIGHT="%d"' % (w, h), 'WIDTH="%d" HEIGHT="%d"' % (rotated_w, rotated_h)).encode()
alto2, _ = convert_bytes(raw2, 2, True, schema)
out.joinpath('fixture.json').write_text(json.dumps({
    'width': w, 'height': h, 'renderScale': scale, 'vertical': True,
    'rawXml': raw_b.decode(), 'rawSha256': sha256(raw_b).hexdigest(),
    'altoXml': alto, 'altoSha256': sha256(alto_b).hexdigest(),
    'second': {'width': rotated_w, 'height': rotated_h, 'rawXml': raw2.decode(), 'rawSha256': sha256(raw2).hexdigest(),
               'altoXml': alto2.decode(), 'altoSha256': sha256(alto2).hexdigest()},
}), encoding='utf-8')
`, 'utf8')
  const config = getOcrConfig()
  execFileSync(config.python, [fixtureScript, join(repoRoot, 'lib'), storageRoot, join(repoRoot, '.data', 'xsd')], { timeout: 60_000 })
  const fixture = JSON.parse(await readFile(join(storageRoot, 'fixture.json'), 'utf8')) as {
    width: number; height: number; renderScale: number; vertical: boolean
    rawXml: string; rawSha256: string; altoXml: string; altoSha256: string
    second: { width: number; height: number; rawXml: string; rawSha256: string; altoXml: string; altoSha256: string }
  }
  const pdfPath = join(storageRoot, 'fixture.pdf')
  const pdfBytes = await readFile(pdfPath)
  const pdfSha = await hashFileSha256(pdfPath)

  // サーバー起動（.env を読まず専用DB・専用ストレージ・制限ロール接続URLだけを渡す）
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const authSecret = 'qa07-local-test-secret-key-0123456789abcdef'
  const roleAppUrl = `${roleUrl.toString()}?options=${encodeURIComponent('-c role=siso_app')}`
  const budgetId = randomUUID()
  viteProcess = spawn(process.execPath, [join(webRoot, 'node_modules', 'vite', 'bin', 'vite.js'), '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--bypass-lock'], {
    cwd: webRoot,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      USERPROFILE: process.env.USERPROFILE,
      NODE_ENV: 'development',
      SISO_DATABASE_URL: roleAppUrl,
      SISO_C1_EVALUATION_BUDGET_ID: budgetId,
      SISO_AUTH_ORIGIN: origin,
      SISO_AUTH_SECRET: authSecret,
      SISO_STORAGE_ROOT: storageRoot,
      SISO_OCR_PYTHON: config.python,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let serverLog = ''
  viteProcess.stdout?.on('data', chunk => { serverLog = (serverLog + String(chunk)).slice(-8000) })
  viteProcess.stderr?.on('data', chunk => { serverLog = (serverLog + String(chunk)).slice(-8000) })

  for (let i = 0; i < 240; i++) {
    try {
      const res = await fetch(`${origin}/api/health`)
      if (res.status === 200) break
    } catch { /* 起動待ち */ }
    if (i === 239) throw new Error(`Nitro起動待機タイムアウト: ${serverLog.slice(-1500)}`)
    await delay(500)
  }

  const api = async (path: string, init: RequestInit = {}, cookie?: string) => {
    const headers = { ...(init.headers as Record<string, string> | undefined) }
    if (init.body && !headers['content-type']) headers['content-type'] = 'application/json'
    if (init.method && init.method !== 'GET') headers.origin = origin
    if (cookie) headers.cookie = cookie
    const res = await fetch(origin + path, { ...init, headers })
    const text = await res.text()
    let body: unknown
    try { body = JSON.parse(text) } catch { body = text }
    return { status: res.status, body }
  }
  const post = (path: string, data: unknown, cookie?: string) =>
    api(path, { method: 'POST', body: JSON.stringify(data) }, cookie)

  // Better Auth の認証ロジックでユーザーを作成し、ログインAPIのレート制限にかからないサーバー側APIでセッションを発行する
  const password = 'Qa07ProductPassword!'
  const { createAuth } = await import('../auth/auth.ts')
  const adminAuth = createAuth(drizzle(adminPool), { origin, secret: authSecret })
  async function registerUser(name: string, role: string) {
    const email = `${name}-${randomUUID().slice(0, 8)}@example.invalid`
    const signedUp = await adminAuth.api.signUpEmail({ body: { name, email, password } })
    const id = signedUp.user.id
    await adminPool.query('update siso.auth_user set role = $2, email_verified = true where id = $1', [id, role])
    const signIn = await adminAuth.api.signInEmail({ body: { email, password }, asResponse: true })
    assert.equal(signIn.status, 200)
    const cookie = (signIn.headers.getSetCookie?.() ?? []).map(value => value.split(';')[0]).join('; ')
    assert.ok(cookie, 'セッションCookieが発行されていること')
    return { id, email, cookie }
  }

  const researcher = await registerUser('researcher', 'researcher')
  const owner = await registerUser('owner', 'owner')
  const member = await registerUser('member', 'member')
  const revocable = await registerUser('revocable', 'researcher')

  async function seedOcrSource(title: string, visibility: 'member' | 'researcher' | 'owner',
    fileMeta: { filename?: string; mimeType?: string } = {}) {
    const sourceId = (await adminPool.query<{ id: number }>(
      'insert into siso.sources (title, visibility, current_version) values ($1, $2, 1) returning id',
      [title, visibility],
    )).rows[0].id
    await adminPool.query('insert into siso.source_revisions (source_id, version, body) values ($1, 1, $2), ($1, 2, $3)',
      [sourceId, `${title}の原文本文`, `${title}の次版本文`])
    const entry = await stageOriginal(storageRoot, pdfBytes)
    await publishOriginal(storageRoot, entry)
    await discardStagedOriginal(storageRoot, entry)
    await adminPool.query(
      `insert into siso.original_files (id, source_id, version, filename, size, sha256, mime_type)
       values ($1, $2, 1, $3, $4, $5, $6)`,
      [entry.id, sourceId, fileMeta.filename ?? 'synthetic.pdf', entry.size, entry.sha256, fileMeta.mimeType ?? 'application/pdf'],
    )
    const common = {
      engine: 'ndlocr-lite', engineVersion: '2.0.0', device: 'cpu',
      inputOriginalFileId: entry.id, inputSha256: entry.sha256,
    }
    const rawBody = { ...common, pages: [fixture, fixture.second].map((entry, i) => ({
      page: i + 1, xml: entry.rawXml, sha256: entry.rawSha256,
    })) }
    const altoBody = {
      ...common, format: 'alto-4.4', schemaVersion: '4.4', coordinateBasis: 'rendered_page_pixels',
      pages: [fixture, fixture.second].map((entry, i) => ({
        page: i + 1, xml: entry.altoXml, sha256: entry.altoSha256, width: entry.width, height: entry.height,
        vertical: fixture.vertical, renderScale: fixture.renderScale, lineCount: 2, text: '葛字神理',
      })),
    }
    const ocrRunId = (await adminPool.query<{ id: string }>(
      `insert into siso.runs (kind, source_id, input_version, original_file_id, created_by, status, finalized_at)
       values ('ocr', $1, 1, $2, $3, 'succeeded', now()) returning id`,
      [sourceId, entry.id, researcher.id],
    )).rows[0].id
    const inserted = (await adminPool.query<{ id: string; kind: string }>(
      `insert into siso.artifacts (source_id, output_version, seq, run_id, kind, body)
       values ($1, 1, 1, $2, 'ocr_raw', $3::jsonb), ($1, 1, 2, $2, 'ocr_alto', $4::jsonb)
       returning id, kind`,
      [sourceId, ocrRunId, JSON.stringify(rawBody), JSON.stringify(altoBody)],
    )).rows
    return {
      sourceId, originalFileId: entry.id, ocrRunId,
      rawId: inserted.find(row => row.kind === 'ocr_raw')!.id,
      altoId: inserted.find(row => row.kind === 'ocr_alto')!.id,
      rawBody, altoBody,
    }
  }

  const main = await seedOcrSource('評価対象史料A', 'researcher')
  const privateSource = await seedOcrSource('オーナー限定史料B', 'owner')
  const memberSource = await seedOcrSource('一般史料M', 'member')
  const octetPdfSource = await seedOcrSource('拡張子判定史料', 'researcher', { filename: 'sample.PDF', mimeType: 'application/octet-stream' })

  const initialRequest = { inputVersion: 1, ocrRunId: main.ocrRunId, targets: [{ page: 1, lineId: 'line_1' }] }
  assert.equal((await post(`/api/sources/${main.sourceId}/evaluation-runs`, initialRequest, researcher.cookie)).status, 503)
  await adminPool.query("insert into siso.budgets (id, label, limit_cents) values ($1, 'QA-07 mock budget', 500)", [budgetId])
  // UUIDの行が存在しても label が C1 専用でなければ別用途の誤指定として 503 で拒否する
  const wrongPurposeBudget = await post(`/api/sources/${main.sourceId}/evaluation-runs`, initialRequest, researcher.cookie)
  assert.equal(wrongPurposeBudget.status, 503)
  assert.equal((wrongPurposeBudget.body as { error: { code: string } }).error.code, 'EVALUATION_BUDGET_UNAVAILABLE')
  await adminPool.query('update siso.budgets set label = $2 where id = $1', [budgetId, C1_EVALUATION_BUDGET_LABEL])
  assert.equal((await post(`/api/sources/${main.sourceId}/evaluation-runs`, { ...initialRequest, budgetId }, researcher.cookie)).status, 400)

  // モックProvider境界（制御可能・実通信なし）
  const mockCalls: { payload: string; transferId: string }[] = []
  const storedResults = new Map<string, string>()
  const reconciledIds: string[] = []
  let maySendAllowed = true
  let maySendHook: ((call: number) => string | false) | undefined
  let maySendCalls = 0
  let beforeMockReturn: (() => Promise<void>) | undefined
  let loseOnReconcile = false
  let mode: 'success' | 'unknown_once' = 'success'

  const resultForPayload = (payload: string) => {
    const parsed = JSON.parse(payload) as { regions: { id: string; text: string }[] }
    return JSON.stringify(parsed.regions.map((region, index) => {
      if (index > 0) return { regionId: region.id, state: 'evaluated', findings: [{ id: `ok_${index}`, kind: 'no_issue', evidence: '一致' }] }
      return {
        regionId: region.id,
        state: 'evaluated',
        findings: [
          {
            id: 'issue_1', kind: 'issue', issue: 'substitution', evidence: '字形が原典と異なる', rect: [20, 20, 80, 30],
            range: [0, 1], candidates: ['舊葛󠄀\r\n字'],
          },
          // 座標を復元できないため rect は付けず、AI申告位置 reportedRect のみに保持する
          { id: 'hold_1', kind: 'unreadable', evidence: '行端がかすれて判読不能', reportedRect: [990, 990, 12, 12] },
        ],
      }
    }))
  }

  const mock: EvaluationMockBoundary = {
    id: 'qa07-product-mock', version: 'v1', costCents: 5,
    async maySend() {
      maySendCalls += 1
      if (maySendHook) return maySendHook(maySendCalls)
      return maySendAllowed ? 'rights-v1' : false
    },
    async call(payload, transferId) {
      mockCalls.push({ payload, transferId })
      const result = resultForPayload(payload)
      storedResults.set(transferId, result)
      if (beforeMockReturn) { const hook = beforeMockReturn; beforeMockReturn = undefined; await hook() }
      if (mode === 'unknown_once') { mode = 'success'; return { unknown: true } }
      return { usageUnits: 2, result }
    },
    async reconcile(transferId) {
      reconciledIds.push(transferId)
      if (loseOnReconcile) return 'lost'
      const result = storedResults.get(transferId)
      return result ? { usageUnits: 2, result } : 'lost'
    },
  }

  const startRunner = async () => {
    const runner = await run({
      connectionString: adminUrl!, schema: 'graphile_worker', concurrency: 1, pollInterval: 100,
      noHandleSignals: true, preset: { worker: { completeJobBatchDelay: 0 } },
      taskList: { 'ocr:evaluate': createEvaluationTask({ pool: restrictedAppPool, mock }) },
    })
    return runner
  }
  workerRunner = await startRunner()

  const runDetail = async (runId: string, cookie = researcher.cookie) => api(`/api/evaluations/runs/${runId}`, {}, cookie)
  const artifactDetail = async (artifactId: string, suffix = '', cookie = researcher.cookie) =>
    api(`/api/evaluations/artifacts/${artifactId}${suffix}`, {}, cookie)

  async function waitRunSucceeded(runId: string, cookie = researcher.cookie) {
    for (let i = 0; i < 150; i++) {
      const res = await runDetail(runId, cookie)
      assert.equal(res.status, 200, JSON.stringify(res.body))
      const detail = res.body as EvaluationRunDetailDto
      if (detail.run.status === 'succeeded') return detail
      if (detail.run.status === 'failed') throw new Error(`Run failed: ${JSON.stringify(detail)}`)
      await delay(200)
    }
    throw new Error(`Run did not succeed in time: ${runId}`)
  }

  const shared = { runId: '', artifactId: '' }

  await t.test('C1の製品Workerは実Provider設定が揃っていてもHTTPを呼ばない', async () => {
    await workerRunner!.stop()
    workerRunner = undefined
    const fetchGuard = encodeURIComponent(`globalThis.fetch = async () => {
      process.stderr.write('UNEXPECTED_PROVIDER_HTTP\\n')
      throw new Error('unexpected_provider_http')
    }`)
    const productWorker = spawn(process.execPath, [
      '--experimental-transform-types',
      '--import', `data:text/javascript,${fetchGuard}`,
      fileURLToPath(new URL('../worker/index.ts', import.meta.url)),
    ], {
      env: {
        ...process.env,
        SISO_WORKER_DATABASE_URL: adminUrl,
        SISO_WORKER_TASK_DATABASE_URL: roleAppUrl,
        SISO_WORKER_SCHEMA: 'graphile_worker',
        SISO_WORKER_APPLY_MIGRATIONS: 'false',
        SISO_STORAGE_ROOT: storageRoot,
        SISO_EVALUATION_MOCK_ENABLED: 'true',
        SISO_EVALUATION_MOCK_COST_CENTS: '1',
        SISO_EVALUATION_PROVIDER: 'moonshot',
        SISO_EVALUATION_REAL_SEND_ENABLED: 'true',
        SISO_EVALUATION_ALLOWED_SOURCE_IDS: String(main.sourceId),
        MOONSHOT_API_KEY: 'c1-test-key',
        MOONSHOT_MODEL: 'c1-test-model',
        MOONSHOT_BASE_URL: 'https://api.moonshot.ai/v1',
        MOONSHOT_BUDGET_USD: '1',
        SISO_QA08_TOTAL_BUDGET_USD: '1',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let workerErrors = ''
    productWorker.stderr?.on('data', chunk => { workerErrors += String(chunk) })
    const closed = new Promise<void>(resolve => productWorker.once('close', () => resolve()))
    try {
      const response = await post(`/api/sources/${main.sourceId}/evaluation-runs`, {
        inputVersion: 1, ocrRunId: main.ocrRunId,
        targets: [{ page: 1, lineId: 'line_1' }],
      }, researcher.cookie)
      assert.equal(response.status, 201)
      const detail = await waitRunSucceeded((response.body as { id: string }).id)
      const persisted = await adminPool.query('select budget_id from siso.runs where id = $1', [detail.run.id])
      assert.equal(persisted.rows[0]?.budget_id, budgetId)
      assert.equal(detail.attempts.length, 1)
      assert.equal(detail.attempts[0]?.provider, 'local-evaluation-mock@v1')
      assert.equal(detail.evaluationArtifactIds.length, 1)
      if (process.env.SISO_QA07_BROWSER === '1') {
        const series = await seedOcrSource('C1 ブラウザ評価', 'researcher')
        const snapshot = async () => (await adminPool.query(
          "select id, body from siso.artifacts where source_id = $1 and kind in ('ocr_raw', 'ocr_alto') order by seq",
          [series.sourceId],
        )).rows
        const before = await snapshot()
        const original = async () => {
          const response = await fetch(`${origin}/api/sources/${series.sourceId}/originals/${series.originalFileId}`,
            { headers: { cookie: researcher.cookie } })
          assert.equal(response.status, 200)
          return createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex')
        }
        const beforeOriginal = await original()
        const { chromium } = createRequire(join(webRoot, 'package.json'))('playwright-core')
        const browser = await chromium.launch({ channel: 'msedge', headless: true })
        try {
          const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
          page.setDefaultTimeout(30_000)
          await page.context().addCookies(researcher.cookie.split('; ').map(pair => {
            const split = pair.indexOf('=')
            return { name: pair.slice(0, split), value: pair.slice(split + 1), url: origin }
          }))
          let externalRequests = 0
          let startRequests = 0
          let interruptStatus = true
          await page.route('**/*', async (route: {
            request(): { url(): string, method(): string }
            abort(): Promise<void>
            continue(): Promise<void>
          }) => {
            const url = new URL(route.request().url())
            if (url.origin !== origin) {
              externalRequests++
              await route.abort()
              return
            }
            if (route.request().method() === 'POST' && url.pathname.endsWith('/evaluation-runs') && !url.search) startRequests++
            if (interruptStatus && url.pathname.startsWith('/api/evaluations/runs/')) {
              interruptStatus = false
              await route.abort()
              return
            }
            await route.continue()
          })
          await page.goto(`${origin}/ocr-review?id=${series.sourceId}`)
          const chooseTarget = async () => {
            await page.getByRole('button', { name: '原典画像', exact: true }).click()
            await page.getByLabel('ALTO行').selectOption('line_1')
            await page.getByRole('button', { name: '評価対象を確認する' }).click()
            await page.getByRole('region', { name: '評価開始前の確認' }).getByText('葛字', { exact: false }).waitFor()
          }
          await chooseTarget()
          await page.getByRole('button', { name: '評価を開始する' }).click()
          const progress = page.getByRole('region', { name: '評価の実行状態' })
          await progress.getByText('状態を取得できません。再取得しています。').waitFor()
          await progress.getByText('完了', { exact: true }).waitFor()
          await page.reload()
          await progress.getByText('完了', { exact: true }).waitFor()
          await page.getByLabel('所見一覧').getByRole('button').first().click()
          await page.getByText('AIの根拠', { exact: true }).waitFor()
          await page.getByTestId('confirm-next-button').click()
          await page.getByLabel('所見一覧').getByRole('button', { name: /確認済み/ }).waitFor()
          const editor = page.locator('.ocr-editor-content .ProseMirror')
          await editor.focus()
          await page.keyboard.insertText('校訂確認')
          const saved = page.waitForResponse((response: { url(): string, status(): number }) =>
            response.url().endsWith('/revisions') && response.status() === 201)
          await page.getByTestId('save-button').click()
          await saved
          assert.deepEqual(await snapshot(), before)
          assert.equal(await original(), beforeOriginal)

          productWorker.kill()
          await closed
          await chooseTarget()
          await page.getByRole('button', { name: '評価を開始する' }).click()
          await progress.getByText('実行待ち', { exact: true }).waitFor()
          await progress.getByRole('button', { name: '評価を取り消す' }).click()
          await progress.getByText('取消済み', { exact: true }).waitFor()
          assert.equal(startRequests, 2)
          assert.equal(externalRequests, 0)
        } finally {
          await browser.close()
        }
      }
    } finally {
      productWorker.kill()
      await closed
      workerRunner = await startRunner()
    }
    assert.doesNotMatch(workerErrors, /UNEXPECTED_PROVIDER_HTTP/)
  })

  await t.test('入力生成→制限ロールJob登録→Graphile Worker→HTTP取得の一貫経路', async () => {
    // クライアントの画像・文字列の直接指定は拒否する
    const forged = await post(`/api/sources/${main.sourceId}/evaluation-runs`, {
      inputVersion: 1, ocrRunId: main.ocrRunId,
      targets: [{ lineId: 'line_1', imageBase64: 'YQ==', text: '偽装' }],
    }, researcher.cookie)
    assert.equal(forged.status, 400)

    // 別版の inputVersion、別史料の OCR Run は拒否
    assert.equal((await post(`/api/sources/${main.sourceId}/evaluation-runs`, {
      inputVersion: 2, ocrRunId: main.ocrRunId, targets: [{ page: 1, lineId: 'line_1' }],
    }, researcher.cookie)).status, 404)
    assert.equal((await post(`/api/sources/${main.sourceId}/evaluation-runs`, {
      inputVersion: 1, ocrRunId: privateSource.ocrRunId, targets: [{ page: 1, lineId: 'line_1' }],
    }, researcher.cookie)).status, 404)
    // 範囲外矩形・存在しない行の拒否
    assert.equal((await post(`/api/sources/${main.sourceId}/evaluation-runs`, {
      inputVersion: 1, ocrRunId: main.ocrRunId, targets: [{ page: 1, rect: [280, 380, 50, 50] }],
    }, researcher.cookie)).status, 400)
    assert.equal((await post(`/api/sources/${main.sourceId}/evaluation-runs`, {
      inputVersion: 1, ocrRunId: main.ocrRunId, targets: [{ page: 1, lineId: 'line_999' }],
    }, researcher.cookie)).status, 400)

    // 正常起動（HTTP 201）→ Run と Job の同一Tx登録（payload は runId のみ）
    const created = await post(`/api/sources/${main.sourceId}/evaluation-runs`, {
      inputVersion: 1, ocrRunId: main.ocrRunId, display: 'markers',
      targets: [
        { id: 'target_line', page: 1, lineId: 'line_1' },
        { id: 'target_missing', page: 1, rect: [150, 200, 40, 30] },
      ],
    }, researcher.cookie)
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const runId = (created.body as { id: string }).id
    const done = await waitRunSucceeded(runId)
    assert.equal(done.evaluationArtifactIds.length, 1)
    assert.equal(done.manifest?.regions.length, 2)
    assert.equal(done.manifest?.display, 'markers')
    const lineRegion = done.manifest!.regions[0]
    assert.deepEqual(lineRegion.altoBox, [20, 20, 80, 30])
    assert.deepEqual(lineRegion.rect, [20, 20, 80, 30])
    assert.equal(lineRegion.text, '葛字')
    assert.equal(done.attempts.length, 1)
    assert.equal(done.attempts[0].outcome, 'settled')
    assert.equal(JSON.stringify(done).includes('imageBase64'), false)

    // DB上でも runs.result は完了時に null になり、Artifactに画像Base64がないこと
    const runRow = (await adminPool.query('select status, result from siso.runs where id = $1', [runId])).rows[0]
    assert.equal(runRow.result, null)
    const artifactId = done.evaluationArtifactIds[0]
    const artifactRow = (await adminPool.query('select kind, body::text body_text from siso.artifacts where id = $1', [artifactId])).rows[0]
    assert.equal(artifactRow.kind, 'ocr_evaluation')
    assert.ok(!artifactRow.body_text.includes('imageBase64'))

    // 実際にモックへ渡った画像・文字列がサーバー生成の切り抜きと一致し、画像ハッシュが保持されている
    assert.ok(mockCalls.length >= 1)
    const sent = JSON.parse(mockCalls[mockCalls.length - 1].payload) as { regions: { id: string; imageSha256: string; text: string }[] }
    assert.equal(sent.regions[0].imageSha256, lineRegion.imageSha256)
    assert.equal(sent.regions[0].text, lineRegion.text)

    // 評価Artifact詳細API: 指摘一覧・判読保留・部分疑義・位置未確定・来歴
    const detailRes = await artifactDetail(artifactId)
    assert.equal(detailRes.status, 200)
    const detail = detailRes.body as Record<string, any>
    assert.equal(detail.lineage.ocrRunId, main.ocrRunId)
    assert.equal(detail.lineage.originalFileId, main.originalFileId)
    assert.equal(detail.lineage.rawArtifactId, main.rawId)
    assert.equal(detail.lineage.altoArtifactId, main.altoId)
    assert.equal(detail.lineage.sourceId, main.sourceId)
    assert.equal(detail.findings.length, 3)
    assert.equal(detail.unreadableFindings.length, 1)
    assert.equal(detail.unreadableFindings[0].rect, undefined)
    assert.deepEqual(detail.unreadableFindings[0].reportedRect, [990, 990, 12, 12])
    assert.equal(detail.partialIssues.length, 1)
    assert.equal(detail.partialIssues[0].regionId, 'target_line')
    assert.equal(detail.partialIssues[0].findings.length, 2)
    assert.equal(JSON.stringify(detail).includes('imageBase64'), false)
    assert.equal((await api(`/api/artifacts/${artifactId}`, {}, researcher.cookie)).status, 404)

    // 既存の汎用Run詳細でも内部の送信前記録・resultが漏れない
    const genericRun = await api(`/api/runs/${runId}`, {}, researcher.cookie)
    assert.equal(genericRun.status, 200)
    for (const attempt of (genericRun.body as { attempts: { result: string | null }[] }).attempts) {
      assert.equal(attempt.result, null)
    }
    assert.equal(JSON.stringify(genericRun.body).includes('rightsVersion'), false)

    // 保存用の参照を共有
    Object.assign(shared, { runId, artifactId })
  })

  const historyPath = (source: typeof main) =>
    `/api/sources/${source.sourceId}/evaluation-runs?version=1&ocrRunId=${source.ocrRunId}&altoArtifactId=${source.altoId}`

  await t.test('評価履歴は基礎OCRとALTOが一致する場合だけ返す', async () => {
    const path = historyPath(main)
    const history = await api(path, {}, researcher.cookie)
    assert.equal(history.status, 200, JSON.stringify(history.body))
    assert.equal((history.body as { runs: { id: string }[] }).runs[0]?.id, shared.runId)
    assert.equal(JSON.stringify(history.body).includes('imageBase64'), false)
    assert.deepEqual((await api(historyPath(memberSource), {}, member.cookie)).body, { runs: [] })
    assert.equal((await api(path, {}, member.cookie)).status, 404)
    for (const wrong of [
      path.replace('/' + main.sourceId + '/', '/' + memberSource.sourceId + '/'),
      path.replace('version=1', 'version=2'),
      path.replace(main.ocrRunId, memberSource.ocrRunId),
      path.replace(main.altoId, memberSource.altoId),
    ]) assert.equal((await api(wrong, {}, researcher.cookie)).status, 404)
    assert.equal((await artifactDetail(shared.artifactId, `?altoArtifactId=${memberSource.altoId}`)).status, 404)
    const memberVisibleRun = await post(`/api/sources/${memberSource.sourceId}/evaluation-runs`, {
      inputVersion: 1, ocrRunId: memberSource.ocrRunId,
      targets: [{ id: 'target_line', page: 1, lineId: 'line_1' }],
    }, researcher.cookie)
    assert.equal(memberVisibleRun.status, 201)
    const result = await waitRunSucceeded((memberVisibleRun.body as { id: string }).id)
    const visibleArtifact = result.evaluationArtifactIds[0]
    assert.equal((await api(historyPath(memberSource), {}, member.cookie)).status, 200)
    assert.equal((await artifactDetail(visibleArtifact, '', member.cookie)).status, 200)
    assert.equal((await post(`/api/evaluations/artifacts/${visibleArtifact}/reviews`, {
      regionId: 'target_line', findingId: 'issue_1', judgment: 'held', evidence: '根拠',
    }, member.cookie)).status, 403)
  })

  // 権限・認可マトリクス（Workerを動かす前に実施）
  await t.test('HTTP認可: 未認証・別史料・別版・権限なし・権限剥奪・不正ID', async () => {
    const { runId, artifactId } = shared
    assert.equal((await runDetail(runId, '')).status, 401)
    assert.equal((await artifactDetail(artifactId, '', '')).status, 401)
    assert.equal((await post(`/api/sources/${main.sourceId}/evaluation-runs`, {
      inputVersion: 1, ocrRunId: main.ocrRunId, targets: [{ lineId: 'line_1' }],
    }, '')).status, 401)

    // member は researcher 限定史料を閲覧できない（404）、member可視の史料では実行権限がなく403
    assert.equal((await artifactDetail(artifactId, '', member.cookie)).status, 404)
    assert.equal((await runDetail(runId, member.cookie)).status, 404)
    assert.equal((await post(`/api/sources/${memberSource.sourceId}/evaluation-runs`, {
      inputVersion: 1, ocrRunId: memberSource.ocrRunId, targets: [{ lineId: 'line_1' }],
    }, member.cookie)).status, 403)

    // 別版・別OCR Run・別史料をクエリで参照する拒否
    assert.equal((await artifactDetail(artifactId, '?version=2')).status, 404)
    assert.equal((await api(`/api/evaluations/runs/${runId}?version=2`, {}, researcher.cookie)).status, 404)
    assert.equal((await artifactDetail(artifactId, `?ocrRunId=${memberSource.ocrRunId}`)).status, 404)
    assert.equal((await api(`/api/evaluations/runs/${runId}?ocrRunId=${memberSource.ocrRunId}`, {}, researcher.cookie)).status, 404)
    assert.equal((await artifactDetail(artifactId, `?sourceId=${memberSource.sourceId}`)).status, 404)

    // 不正なID・OCR ALTOのArtifact IDを評価APIに渡した場合も404
    assert.equal((await artifactDetail('not-a-uuid')).status, 404)
    assert.equal((await artifactDetail(randomUUID())).status, 404)
    assert.equal((await artifactDetail(main.altoId)).status, 404)

    // 別史料（オーナー限定B）の評価成果をownerは取得でき、researcherは取得できない
    const privateRun = await post(`/api/sources/${privateSource.sourceId}/evaluation-runs`, {
      inputVersion: 1, ocrRunId: privateSource.ocrRunId, targets: [{ page: 1, lineId: 'line_1' }],
    }, owner.cookie)
    assert.equal(privateRun.status, 201)
    const privateDone = await waitRunSucceeded((privateRun.body as { id: string }).id, owner.cookie)
    const privateArtifact = privateDone.evaluationArtifactIds[0]
    assert.equal((await artifactDetail(privateArtifact, '', owner.cookie)).status, 200)
    assert.equal((await artifactDetail(privateArtifact, '', researcher.cookie)).status, 404)

    // 権限剥奪後の拒否（同一セッションCookieのまま）
    assert.equal((await artifactDetail(artifactId, '', revocable.cookie)).status, 200)
    await adminPool.query("update siso.auth_user set role = 'member' where id = $1", [revocable.id])
    assert.equal((await artifactDetail(artifactId, '', revocable.cookie)).status, 404)
    await adminPool.query("update siso.auth_user set role = 'researcher' where id = $1", [revocable.id])
    assert.equal((await artifactDetail(artifactId, '', revocable.cookie)).status, 200)

    // 利用停止後の既存セッション拒否
    await adminPool.query('update siso.auth_user set stopped = true where id = $1', [revocable.id])
    assert.equal((await artifactDetail(artifactId, '', revocable.cookie)).status, 401)
    assert.equal((await runDetail(runId, revocable.cookie)).status, 401)
    await adminPool.query('update siso.auth_user set stopped = false where id = $1', [revocable.id])
  })

  // ここからキューWorkerを止め、制限ロールのTaskを直接起動して競合・権限・再試行・費用を確定的に検証する
  await workerRunner.stop()
  workerRunner = undefined
  const task = createEvaluationTask({ pool: restrictedAppPool, mock })
  const runTask = async (runId: string): Promise<void> => {
    await task({ runId }, { logger: { warn() {}, info() {}, error() {} } } as unknown as Parameters<Task>[1])
  }

  await t.test('Worker: 権限剥奪・取消競合・再試行冪等性・AI-H送信直前拒否・AI-I予算と到達不明照合', async () => {
    const artifactCount = async (runId: string) => (await adminPool.query<{ n: string }>(
      "select count(*)::text n from siso.artifacts where run_id = $1 and kind = 'ocr_evaluation'", [runId],
    )).rows[0].n
    const runState = async (runId: string) => (await adminPool.query<{ status: string; result: string | null }>(
      'select status, result from siso.runs where id = $1', [runId],
    )).rows[0]
    const startViaHttp = async (userCookie = researcher.cookie) => {
      const res = await post(`/api/sources/${main.sourceId}/evaluation-runs`, {
        inputVersion: 1, ocrRunId: main.ocrRunId,
        targets: [{ id: 'target_line', page: 1, lineId: 'line_1' }],
      }, userCookie)
      assert.equal(res.status, 201, JSON.stringify(res.body))
      return (res.body as { id: string }).id
    }

    // 1. 開始時の権限剥奪: 成果0・モック送信0
    const deniedRun = await startViaHttp(revocable.cookie)
    await adminPool.query("update siso.auth_user set role = 'member' where id = $1", [revocable.id])
    const callsBefore = mockCalls.length
    await runTask(deniedRun)
    assert.equal(failureCodeFromRun('failed', (await runState(deniedRun)).result), 'permission_denied')
    assert.equal(await artifactCount(deniedRun), '0')
    assert.equal(mockCalls.length, callsBefore)
    await adminPool.query("update siso.auth_user set role = 'researcher' where id = $1", [revocable.id])

    // 2. 既存のHTTP取消APIで pending Run を取消してからWorker実行 → 成果0
    const cancelledRun = await startViaHttp()
    assert.equal((await post(`/api/runs/${cancelledRun}/cancel`, {}, researcher.cookie)).status, 200)
    await runTask(cancelledRun)
    assert.equal((await runState(cancelledRun)).status, 'cancelled')
    assert.equal(await artifactCount(cancelledRun), '0')

    // 3. モック送信中の取消との競合: 判明した費用は精算しつつ成果は確定しない
    const raceRun = await startViaHttp()
    const budgetBefore = (await adminPool.query('select reserved_cents, used_cents from siso.budgets where id = $1', [budgetId])).rows[0]
    beforeMockReturn = async () => {
      const runningHistory = await api(historyPath(main), {}, researcher.cookie)
      assert.ok((runningHistory.body as { runs: { id: string; status: string; artifactId: string | null }[] }).runs
        .some(row => row.id === raceRun && row.status === 'running' && row.artifactId === null))
      await adminPool.query("update siso.runs set status = 'cancelled', finalized_at = now() where id = $1", [raceRun])
    }
    await runTask(raceRun)
    assert.equal((await runState(raceRun)).status, 'cancelled')
    assert.equal(await artifactCount(raceRun), '0')
    const budgetAfterRace = (await adminPool.query('select reserved_cents, used_cents from siso.budgets where id = $1', [budgetId])).rows[0]
    assert.equal(budgetAfterRace.reserved_cents, budgetBefore.reserved_cents)
    assert.equal(budgetAfterRace.used_cents - budgetBefore.used_cents, 5)

    // 4. 送信直前の再確認で許諾が失効（1回目の maySend 後に拒否）: 送信0・予約返却・精算0
    const consentRun = await startViaHttp()
    maySendCalls = 0
    maySendHook = (n) => n === 1 ? 'rights-v1' : false
    const budgetBeforeConsent = (await adminPool.query('select reserved_cents, used_cents from siso.budgets where id = $1', [budgetId])).rows[0]
    const callsBeforeConsent = mockCalls.length
    await runTask(consentRun)
    maySendHook = undefined
    assert.equal(failureCodeFromRun('failed', (await runState(consentRun)).result), 'transfer_denied')
    assert.equal(mockCalls.length, callsBeforeConsent)
    assert.equal(await artifactCount(consentRun), '0')
    const budgetAfterConsent = (await adminPool.query('select reserved_cents, used_cents from siso.budgets where id = $1', [budgetId])).rows[0]
    assert.equal(budgetAfterConsent.reserved_cents, budgetBeforeConsent.reserved_cents)
    assert.equal(budgetAfterConsent.used_cents, budgetBeforeConsent.used_cents)

    // 5. 到達不明（unknown）→ send_pending 保持 → 再試行で reconcile により再送0・成果1・精算1回
    const unknownRun = await startViaHttp()
    mode = 'unknown_once'
    const pendingHistory = await api(historyPath(main), {}, researcher.cookie)
    assert.ok((pendingHistory.body as { runs: { id: string; status: string; artifactId: string | null }[] }).runs
      .some(row => row.id === unknownRun && row.status === 'pending' && row.artifactId === null))
    const callsBeforeUnknown = mockCalls.length
    await assert.rejects(runTask(unknownRun), /transfer_unknown/)
    const unknownHistory = await api(historyPath(main), {}, researcher.cookie)
    assert.ok((unknownHistory.body as { runs: { id: string; status: string }[] }).runs
      .some(row => row.id === unknownRun && row.status === 'unknown'))
    const attemptPending = (await adminPool.query<{ outcome: string; result: string | null }>(
      "select outcome, result from siso.attempts where run_id = $1", [unknownRun],
    )).rows[0]
    assert.equal(attemptPending.outcome, 'send_pending')
    assert.equal(JSON.stringify(attemptPending).includes('imageBase64'), false)
    await runTask(unknownRun)
    assert.equal(mockCalls.length, callsBeforeUnknown + 1, '照合ではモック再送しない')
    assert.equal(reconciledIds.length, 1)
    assert.deepEqual(await runState(unknownRun), { status: 'succeeded', result: null })
    assert.equal(await artifactCount(unknownRun), '1')
    const afterSettle = (await adminPool.query('select reserved_cents, used_cents from siso.budgets where id = $1', [budgetId])).rows[0]
    // 完了後の再投入（冪等性）
    await runTask(unknownRun)
    assert.equal(await artifactCount(unknownRun), '1')
    const afterRepeat = (await adminPool.query('select reserved_cents, used_cents from siso.budgets where id = $1', [budgetId])).rows[0]
    assert.deepEqual(afterRepeat, afterSettle)

    // 5b. unknown で send_pending が残ったRunを取消しても、再試行時の照合と精算（または予約返却）は行われ、成果だけは残らない
    for (const outcome of ['result', 'lost'] as const) {
      const unknownCancelRun = await startViaHttp()
      const budgetBeforeCancel = (await adminPool.query('select reserved_cents, used_cents from siso.budgets where id = $1', [budgetId])).rows[0]
      mode = 'unknown_once'
      await assert.rejects(runTask(unknownCancelRun), /transfer_unknown/)
      assert.equal((await post(`/api/runs/${unknownCancelRun}/cancel`, {}, researcher.cookie)).status, 200)
      loseOnReconcile = outcome === 'lost'
      await runTask(unknownCancelRun)
      loseOnReconcile = false
      assert.equal((await runState(unknownCancelRun)).status, 'cancelled')
      assert.equal(await artifactCount(unknownCancelRun), '0')
      const budgetAfterCancel = (await adminPool.query('select reserved_cents, used_cents from siso.budgets where id = $1', [budgetId])).rows[0]
      assert.equal(budgetAfterCancel.reserved_cents, budgetBeforeCancel.reserved_cents)
      assert.equal(budgetAfterCancel.used_cents - budgetBeforeCancel.used_cents, outcome === 'lost' ? 0 : 5)
      const attemptOutcome = (await adminPool.query('select outcome from siso.attempts where run_id = $1', [unknownCancelRun])).rows[0].outcome
      assert.equal(attemptOutcome, outcome === 'lost' ? 'lost' : 'settled')
    }

    // 5c. ファイル名の .pdf（大文字含む）と application/octet-stream でも既存OCRと同じPDFとして処理する
    const octetRun = await post(`/api/sources/${octetPdfSource.sourceId}/evaluation-runs`, {
      inputVersion: 1, ocrRunId: octetPdfSource.ocrRunId,
      targets: [{ id: 'target_line', page: 1, lineId: 'line_1' }],
    }, researcher.cookie)
    assert.equal(octetRun.status, 201, JSON.stringify(octetRun.body))
    await runTask((octetRun.body as { id: string }).id)
    assert.equal((await runState((octetRun.body as { id: string }).id)).status, 'succeeded')
    assert.equal(await artifactCount((octetRun.body as { id: string }).id), '1')

    // 6. 予算不足（残枠 < mock費用）ではモック呼出し0件
    await adminPool.query('update siso.budgets set limit_cents = used_cents + 2 where id = $1', [budgetId])
    const poorRun = await startViaHttp()
    const callsBeforePoor = mockCalls.length
    await runTask(poorRun)
    await adminPool.query('update siso.budgets set limit_cents = 500 where id = $1', [budgetId])
    assert.equal(failureCodeFromRun('failed', (await runState(poorRun)).result), 'budget_denied')
    assert.equal(mockCalls.length, callsBeforePoor)
    const failedHistory = await api(historyPath(main), {}, researcher.cookie)
    assert.ok((failedHistory.body as { runs: { id: string; status: string }[] }).runs
      .some(row => row.id === poorRun && row.status === 'failed'))
  })

  await t.test('モック無効時は実Provider環境変数があっても外部へフォールバックせず予約を返却して拒否する', async () => {
    const envKeys = [
      'SISO_EVALUATION_MOCK_ENABLED', 'SISO_EVALUATION_PROVIDER', 'SISO_EVALUATION_REAL_SEND_ENABLED',
      'SISO_EVALUATION_ALLOWED_SOURCE_IDS', 'MOONSHOT_API_KEY', 'MOONSHOT_MODEL', 'MOONSHOT_BASE_URL',
      'MOONSHOT_BUDGET_USD', 'SISO_QA08_TOTAL_BUDGET_USD',
    ] as const
    const saved = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
    const originalFetch = globalThis.fetch
    let externalFetches = 0
    try {
      Object.assign(process.env, {
        SISO_EVALUATION_PROVIDER: 'moonshot', SISO_EVALUATION_REAL_SEND_ENABLED: 'true',
        SISO_EVALUATION_ALLOWED_SOURCE_IDS: String(main.sourceId),
        MOONSHOT_API_KEY: 'should-not-be-used', MOONSHOT_MODEL: 'unused-model',
        MOONSHOT_BASE_URL: 'https://api.moonshot.ai/v1', MOONSHOT_BUDGET_USD: '10',
        SISO_QA08_TOTAL_BUDGET_USD: '10',
      })
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (target.startsWith(origin)) return originalFetch(input, init)
        externalFetches++
        throw new Error('unexpected_external_fetch')
      }) as typeof fetch

      for (const flag of [undefined, 'false']) {
        if (flag === undefined) delete process.env.SISO_EVALUATION_MOCK_ENABLED
        else process.env.SISO_EVALUATION_MOCK_ENABLED = flag

        const disabledRun = (await post(`/api/sources/${main.sourceId}/evaluation-runs`, {
          inputVersion: 1, ocrRunId: main.ocrRunId, targets: [{ id: 't1', page: 1, lineId: 'line_1' }],
        }, researcher.cookie)).body as { id: string }
        const budgetBefore = (await adminPool.query(
          'select reserved_cents, used_cents from siso.budgets where id = $1', [budgetId],
        )).rows[0]
        const callsBefore = mockCalls.length

        // worker/index.ts と同じローカルモック固定境界を、実Provider設定ありの環境で実行する
        const disabledTask = createEvaluationTask({ pool: restrictedAppPool, mock: createLocalEvaluationMock() })
        await disabledTask({ runId: disabledRun.id }, { logger: { warn() {}, info() {}, error() {} } } as unknown as Parameters<Task>[1])

        const state = (await adminPool.query<{ status: string; result: string | null }>(
          'select status, result from siso.runs where id = $1', [disabledRun.id],
        )).rows[0]
        assert.equal(state.status, 'failed')
        assert.equal(failureCodeFromRun('failed', state.result), 'transfer_denied')
        assert.equal(Number((await adminPool.query('select count(*) n from siso.attempts where run_id = $1', [disabledRun.id])).rows[0].n), 0)
        assert.equal(Number((await adminPool.query('select count(*) n from siso.artifacts where run_id = $1', [disabledRun.id])).rows[0].n), 0)
        assert.deepEqual(
          (await adminPool.query('select reserved_cents, used_cents from siso.budgets where id = $1', [budgetId])).rows[0],
          budgetBefore,
          '拒否時に予算予約は全額返却され消費・保留が増えないこと',
        )
        assert.equal(mockCalls.length, callsBefore)
        assert.equal(externalFetches, 0)
      }
    } finally {
      globalThis.fetch = originalFetch
      for (const key of envKeys) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
    }
  })

  await t.test('校訂・正式採用との分離・人間の確認履歴の保持・不変性', async () => {
    const { artifactId } = shared
    const bodyBefore = (await adminPool.query('select md5(body::text) h from siso.artifacts where id = $1', [artifactId])).rows[0].h
    const rawBefore = (await adminPool.query('select md5(body::text) h from siso.artifacts where id = $1', [main.rawId])).rows[0].h
    const altoBefore = (await adminPool.query('select md5(body::text) h from siso.artifacts where id = $1', [main.altoId])).rows[0].h

    // 評価成果からの直接校訂・直接採用は拒否される
    const revise = await post(`/api/artifacts/${artifactId}/revisions`, { text: 'AIの候補文', baseVersionId: null }, researcher.cookie)
    assert.equal(revise.status, 400)
    const adopt = await post(`/api/artifacts/${artifactId}/adopt`, { expectedSourceVersion: 1 }, researcher.cookie)
    assert.equal(adopt.status, 400)
    assert.equal((await adminPool.query("select count(*)::int n from siso.artifacts where kind = 'ocr_revised' and parent_artifact_id = $1", [artifactId])).rows[0].n, 0)
    assert.equal((await adminPool.query('select current_version from siso.sources where id = $1', [main.sourceId])).rows[0].current_version, 1)

    // 人間の確認履歴の追記（HTTP）と取得・isOwnの出し分け
    const reviewRes = await post(`/api/evaluations/artifacts/${artifactId}/reviews`, {
      regionId: 'target_line', findingId: 'issue_1', judgment: 'confirmed', evidence: '原典画像を目視して確認した',
    }, researcher.cookie)
    assert.equal(reviewRes.status, 201, JSON.stringify(reviewRes.body))
    // 存在しない指摘ID・memberからの確認追記は拒否
    assert.equal((await post(`/api/evaluations/artifacts/${artifactId}/reviews`, {
      regionId: 'target_line', findingId: 'missing', judgment: 'held', evidence: '根拠',
    }, researcher.cookie)).status, 404)
    // member は researcher 限定史料そのものを閲覧できないため 404（存在を秘匿）
    assert.equal((await post(`/api/evaluations/artifacts/${artifactId}/reviews`, {
      regionId: 'target_line', findingId: 'issue_1', judgment: 'held', evidence: '根拠',
    }, member.cookie)).status, 404)
    await adminPool.query('update siso.auth_user set stopped = true where id = $1', [revocable.id])
    try {
      const stoppedReview = await post(`/api/evaluations/artifacts/${artifactId}/reviews`, {
        regionId: 'target_line', findingId: 'issue_1', judgment: 'held', evidence: '利用停止中',
      }, revocable.cookie)
      assert.ok([401, 403, 404].includes(stoppedReview.status), JSON.stringify(stoppedReview.body))
    } finally {
      await adminPool.query('update siso.auth_user set stopped = false where id = $1', [revocable.id])
    }

    // 別トランザクションが公開範囲を更新中に確認を開始し、ロック取得後の値で拒否されることを確認する。
    const blocker = await adminPool.connect()
    try {
      await blocker.query('begin')
      await blocker.query("update siso.sources set visibility = 'owner' where id = $1", [main.sourceId])
      const pendingReview = post(`/api/evaluations/artifacts/${artifactId}/reviews`, {
        regionId: 'target_line', findingId: 'issue_1', judgment: 'held', evidence: '公開範囲変更と並行',
      }, researcher.cookie)
      let waiting = false
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        await delay(50)
        const result = await adminPool.query(
          "select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like 'select visibility from siso.sources%for share'",
        )
        waiting = !!result.rowCount
      }
      await blocker.query('commit')
      assert.equal((await pendingReview).status, 403)
      assert.ok(waiting, '確認処理は公開範囲を変更するトランザクションの終了を待つ')
      assert.equal((await artifactDetail(artifactId, '', researcher.cookie)).status, 404)
    } finally {
      await blocker.query('rollback')
      blocker.release()
      await adminPool.query("update siso.sources set visibility = 'researcher' where id = $1", [main.sourceId])
    }

    const researcherDetail = (await artifactDetail(artifactId, '', researcher.cookie)).body as Record<string, any>
    assert.equal(researcherDetail.reviews.length, 1)
    assert.equal(researcherDetail.reviews[0].judgment, 'confirmed')
    assert.equal(researcherDetail.reviews[0].isOwn, true)
    assert.equal(researcherDetail.reviews[0].editedBy, undefined)
    const ownerDetail = (await artifactDetail(artifactId, '', owner.cookie)).body as Record<string, any>
    assert.equal(ownerDetail.reviews[0].isOwn, false)

    // 評価成果・原典・OCR生XML/ALTO・既存本文は一切変更されていない
    assert.equal((await adminPool.query('select md5(body::text) h from siso.artifacts where id = $1', [artifactId])).rows[0].h, bodyBefore)
    assert.equal((await adminPool.query('select md5(body::text) h from siso.artifacts where id = $1', [main.rawId])).rows[0].h, rawBefore)
    assert.equal((await adminPool.query('select md5(body::text) h from siso.artifacts where id = $1', [main.altoId])).rows[0].h, altoBefore)
    assert.equal((await adminPool.query('select sha256 from siso.original_files where id = $1', [main.originalFileId])).rows[0].sha256, pdfSha)
    assert.equal((await adminPool.query('select body from siso.source_revisions where source_id = $1 and version = 1', [main.sourceId])).rows[0].body, '評価対象史料Aの原文本文')

    // 人間が確認したうえで既存の ocr_alto から校訂する正規経路は機能する
    const humanRevision = await post(`/api/artifacts/${main.altoId}/revisions`, { text: '人間が校訂した本文', baseVersionId: null }, researcher.cookie)
    assert.equal(humanRevision.status, 201)
  })

  await t.test('校訂保存はロック後の公開範囲・利用者状態で認可し、OCCを維持する', async () => {
    const path = `/api/artifacts/${main.altoId}/revisions`
    const request = { text: '保存前の草稿', baseVersionId: null }
    const count = async () => (await adminPool.query(`
      select (select count(*) from siso.artifacts where source_id = $1 and kind = 'ocr_revised') as revisions,
             (select count(*) from siso.artifact_adoptions where source_id = $1) as adoptions
    `, [main.sourceId])).rows[0]
    const before = await count()

    for (const [role, stopped] of [['member', false], ['researcher', true]] as const) {
      await adminPool.query('update siso.auth_user set role = $1, stopped = $2 where id = $3', [role, stopped, revocable.id])
      const result = await post(path, request, revocable.cookie)
      assert.ok([401, 403, 404].includes(result.status))
    }
    await adminPool.query("update siso.auth_user set role = 'researcher', stopped = false where id = $1", [revocable.id])

    const blocker = await adminPool.connect()
    try {
      await blocker.query('begin')
      await blocker.query("update siso.sources set visibility = 'owner' where id = $1", [main.sourceId])
      const save = post(path, request, researcher.cookie)
      let waiting = false
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        await delay(50)
        const result = await adminPool.query(
          "select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like 'select %visibility%from %sources%for share'",
        )
        waiting = !!result.rowCount
      }
      await blocker.query('commit')
      assert.equal((await save).status, 403)
      assert.ok(waiting, '校訂の保存は史料行のロックを待つ')
      assert.equal((await post(path, request, researcher.cookie)).status, 404)
    } finally {
      await blocker.query('rollback')
      blocker.release()
      await adminPool.query("update siso.sources set visibility = 'researcher' where id = $1", [main.sourceId])
    }
    assert.equal((await post(path, request, researcher.cookie)).status, 409)
    assert.deepEqual(await count(), before)
  })

  await t.test('原典プレビューの描画情報はPDFの回転と画像の格納方向を区別する', async () => {
    const preview = (fileId: string, page: number) =>
      `${origin}/api/sources/${main.sourceId}/originals/${fileId}/preview?page=${page}&basis=rendered_page_pixels`
    const headers = { cookie: researcher.cookie }
    const rotated = await fetch(preview(main.originalFileId, 2), { headers })
    assert.equal(rotated.status, 200)
    assert.deepEqual(JSON.parse(rotated.headers.get('x-siso-page-frame') ?? 'null'), {
      page: 2, width: fixture.second.width, height: fixture.second.height, rotation: 90,
      renderScale: fixture.renderScale, originalSha256: pdfSha, basis: 'rendered_page_pixels',
    })
    const entry = await stageOriginal(storageRoot, await readFile(join(storageRoot, 'oriented.jpg')))
    await publishOriginal(storageRoot, entry)
    await discardStagedOriginal(storageRoot, entry)
    await adminPool.query(
      "insert into siso.original_files (id, source_id, version, filename, size, sha256, mime_type) values ($1, $2, 1, 'oriented.jpg', $3, $4, 'image/jpeg')",
      [entry.id, main.sourceId, entry.size, entry.sha256],
    )
    const image = await fetch(preview(entry.id, 1), { headers })
    assert.equal(image.status, 200)
    assert.equal(image.headers.get('content-type'), 'image/png')
    const frame = JSON.parse(image.headers.get('x-siso-page-frame') ?? 'null')
    const png = Buffer.from(await image.arrayBuffer())
    assert.deepEqual([frame.width, frame.height, frame.rotation], [300, 400, 0])
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [300, 400])
    assert.equal((await fetch(preview(entry.id, 1), { headers: { cookie: member.cookie } })).status, 404)
  })

  await t.test('PC・モバイルで評価履歴を切り替え、旧詳細の応答を破棄する', {
    skip: process.env.SISO_QA07_BROWSER !== '1',
    timeout: 150_000,
  }, async () => {
    // 別版参照の検証用に先に作った第2版を現行版にし、第3版への正式採用を検証する。
    await adminPool.query('update siso.sources set current_version = 2 where id = $1', [main.sourceId])
    const { chromium } = createRequire(join(webRoot, 'package.json'))('playwright-core')
    const browser = await chromium.launch({ channel: 'msedge', headless: true })
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      page.setDefaultTimeout(15_000)
      await page.context().addCookies(researcher.cookie.split('; ').map(pair => {
        const split = pair.indexOf('=')
        return { name: pair.slice(0, split), value: pair.slice(split + 1), url: origin }
      }))
      const history = (await api(historyPath(main), {}, researcher.cookie)).body as {
        runs: { id: string; artifactId: string | null }[]
      }
      const completed = history.runs.flatMap((row, index) => row.artifactId ? [{ artifactId: row.artifactId, index }] : [])
      assert.ok(completed.length >= 2)
      const [slow, next] = completed
      let releaseSlow!: () => void
      let markSlowStarted!: () => void
      const slowStarted = new Promise<void>(resolve => { markSlowStarted = resolve })
      const waitSlow = new Promise<void>(resolve => { releaseSlow = resolve })
      // 試験用に出所が確認済みの成果を表現し、転記操作を検証する。実Providerには送信しない。
      type FixtureRoute = {
        fetch(): Promise<{ json(): Promise<Record<string, unknown>> }>
        fulfill(options: { json: unknown }): Promise<void>
      }
      await page.route(/\/api\/sources\/\d+\/evaluation-runs\?/, async (route: FixtureRoute) => {
        const body = await (await route.fetch()).json()
        const runs = body.runs as { id: string, artifactId: string | null }[]
        await route.fulfill({ json: {
          ...body, runs: runs.map(row => row.artifactId === next!.artifactId
            ? { ...row, model: 'verified-fixture-model', promptVersion: 'verified-fixture-v1' }
            : row),
        } })
      })
      await page.route(new RegExp(`/api/evaluations/artifacts/${next!.artifactId}(?:\\?|$)`), async (route: FixtureRoute) => {
        const body = await (await route.fetch()).json()
        await route.fulfill({ json: { ...body, manifest: { ...body.manifest as object, promptVersion: 'verified-fixture-v1' } } })
      })
      // 先に選んだ評価の実API応答だけを遅らせる。
      const slowResponse = (await artifactDetail(slow!.artifactId)).body
      await page.route(new RegExp(`/api/evaluations/artifacts/${slow!.artifactId}(?:\\?|$)`), async (route: {
        fulfill: (options: { json: unknown }) => Promise<void>
      }) => {
        markSlowStarted()
        await waitSlow
        await route.fulfill({ json: slowResponse }).catch(() => {})
      })
      await page.goto(`${origin}/ocr-review?id=${main.sourceId}&artifact=${main.altoId}`)
      const triggers = page.getByLabel('評価履歴', { exact: true }).getByRole('button')
      await triggers.first().waitFor()
      assert.equal(await triggers.first().getAttribute('data-state'), 'active')
      await triggers.nth(slow!.index).click()
      await Promise.race([slowStarted, delay(10_000, undefined, { ref: false }).then(() => assert.fail('旧評価の詳細要求を捕捉できませんでした'))])
      await triggers.nth(next!.index).click()
      await page.getByLabel('所見詳細').waitFor()
      releaseSlow()
      assert.equal(await triggers.nth(next!.index).getAttribute('data-state'), 'active')
      await page.getByText('AIの根拠', { exact: true }).waitFor()
      const findingList = page.getByLabel('所見一覧').getByRole('button')
      await findingList.first().click()
      const viewer = page.locator('.viewer-frame[data-state="ready"]')
      const marker = viewer.locator('.finding-marker')
      await marker.waitFor()
      await findingList.nth(1).click()
      await marker.click()
      assert.equal(await findingList.first().getAttribute('aria-pressed'), 'true')
      const measure = () => page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('.viewer-host canvas')!
        const marker = document.querySelector<SVGRectElement>('.finding-marker')!.getBoundingClientRect()
        const bounds = canvas.getBoundingClientRect()
        const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data
        const scaleX = bounds.width / canvas.width
        const scaleY = bounds.height / canvas.height
        let left = canvas.width, top = canvas.height, right = 0, bottom = 0
        for (let y = 0; y < canvas.height; y++) {
          for (let x = 0; x < canvas.width; x++) {
            const i = (y * canvas.width + x) * 4
            if (pixels[i + 3] < 200 || pixels[i] > 45 || pixels[i + 1] > 45 || pixels[i + 2] > 45) continue
            left = Math.min(left, x)
            top = Math.min(top, y)
            right = Math.max(right, x + 1)
            bottom = Math.max(bottom, y + 1)
          }
        }
        return Math.max(
          Math.abs(bounds.left + left * scaleX - marker.left), Math.abs(bounds.top + top * scaleY - marker.top),
          Math.abs(bounds.left + right * scaleX - marker.right), Math.abs(bounds.top + bottom * scaleY - marker.bottom),
        )
      })
      const errors: number[] = []
      await page.getByRole('button', { name: '全体を表示', exact: true }).click()
      await delay(750)
      errors.push(await measure())
      await findingList.first().click()
      await page.getByRole('button', { name: '拡大', exact: true }).click()
      await delay(750)
      errors.push(await measure())
      const box = await viewer.boundingBox()
      assert.ok(box)
      await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.3)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width * 0.7 - 12, box.y + box.height * 0.3 + 14, { steps: 5 })
      await page.mouse.up()
      await delay(750)
      errors.push(await measure())
      const edge = page.getByRole('separator', { name: '評価欄の幅' })
      await edge.scrollIntoViewIfNeeded()
      const edgeBox = await edge.boundingBox()
      assert.ok(edgeBox)
      const edgeY = Math.max(60, edgeBox.y + 60)
      await page.mouse.move(edgeBox.x + edgeBox.width / 2, edgeY)
      await page.mouse.down()
      await page.mouse.move(edgeBox.x + edgeBox.width / 2 + 35, edgeY, { steps: 5 })
      await page.mouse.up()
      assert.ok(Number(await edge.getAttribute('aria-valuenow')) > 21)
      await page.getByRole('button', { name: '全体を表示', exact: true }).click()
      await delay(750)
      errors.push(await measure())
      console.log(`座標誤差 CSS px（全体・拡大・パン・幅変更） ${errors.map(error => error.toFixed(3)).join(' / ')}`)
      assert.ok(errors.every(error => error <= 2), JSON.stringify(errors))

      await page.getByRole('button', { name: '矩形を選択', exact: true }).click()
      await marker.scrollIntoViewIfNeeded()
      const dragBox = await marker.boundingBox()
      assert.ok(dragBox)
      await page.mouse.move(dragBox.x, dragBox.y)
      await page.mouse.down()
      await page.mouse.move(dragBox.x + dragBox.width, dragBox.y + dragBox.height, { steps: 6 })
      await page.mouse.up()
      const manual = page.getByTestId('manual-region')
      await manual.waitFor()
      const result = (await manual.textContent()).match(/手動選択 · 1ページ · (\d+), (\d+), (\d+), (\d+) px/)
      assert.ok(result)
      const [x, y, width, height] = result.slice(1).map(Number)
      // ブラウザがポインターイベントをCSSピクセルへ丸めるため、端点で誤差を測る。
      const endpointError = Math.max(Math.abs(x - 20), Math.abs(y - 20), Math.abs(x + width - 100), Math.abs(y + height - 50))
      assert.ok(endpointError <= 1, `手動矩形の端点誤差 ${endpointError} 原典px`)
      const selectedBox = await viewer.locator('.manual-marker').boundingBox()
      assert.ok(selectedBox)
      // 操作欄の折り返しでビューア自体が移動する場合も、同じ描画時点で画像内の位置を比較する。
      const referenceBox = await marker.boundingBox()
      assert.ok(referenceBox)
      const dragError = Math.max(Math.abs(selectedBox.x - referenceBox.x), Math.abs(selectedBox.y - referenceBox.y),
        Math.abs(selectedBox.x + selectedBox.width - referenceBox.x - referenceBox.width),
        Math.abs(selectedBox.y + selectedBox.height - referenceBox.y - referenceBox.height))
      console.log(`手動矩形の往復誤差 ${dragError.toFixed(3)} CSS px、端点 ${endpointError} 原典px`)
      assert.ok(dragError <= 2)
      await page.setViewportSize({ width: 390, height: 844 })
      const panes = page.getByRole('group', { name: '作業領域' })
      await panes.getByRole('button', { name: '評価', exact: true }).click()
      await manual.waitFor({ state: 'hidden' })
      await panes.getByRole('button', { name: '原典・OCR' }).click()
      await manual.waitFor()
      assert.equal((await manual.textContent()).trim(), result[0])
      await page.setViewportSize({ width: 1280, height: 900 })
      await page.getByRole('button', { name: '選択範囲を解除' }).click()
      assert.equal(await manual.count(), 0)
      await page.getByRole('button', { name: '矩形を選択', exact: true }).click()
      await marker.scrollIntoViewIfNeeded()
      const newDragBox = await marker.boundingBox()
      assert.ok(newDragBox)
      await page.mouse.move(newDragBox.x, newDragBox.y)
      await page.mouse.down()
      await page.mouse.move(newDragBox.x + newDragBox.width, newDragBox.y + newDragBox.height, { steps: 6 })
      await page.mouse.up()
      await manual.waitFor()
      await page.getByRole('button', { name: '次のページ', exact: true }).click()
      await viewer.waitFor()
      assert.equal(await manual.count(), 0)
      assert.equal(await viewer.locator('.finding-marker').count(), 0)
      await findingList.first().click()
      await marker.waitFor()
      assert.equal(await manual.count(), 0)
      await triggers.first().click()
      assert.equal(await viewer.locator('.finding-marker').count(), 0)
      await triggers.nth(next!.index).click()
      await marker.waitFor()

      const reviewPath = `**/api/evaluations/artifacts/${next!.artifactId}/reviews`
      let reviewPosts = 0
      let loseReviewHistory = false
      await page.route(new RegExp(`/api/evaluations/artifacts/${next!.artifactId}(?:\\?|$)`), async (route: {
        abort: () => Promise<void>
        continue: () => Promise<void>
      }) => {
        if (loseReviewHistory) {
          loseReviewHistory = false
          await route.abort()
          return
        }
        await route.continue()
      })
      await page.route(reviewPath, async (route: {
        fetch: (options: { maxRetries: number }) => Promise<{ status: () => number }>
        abort: () => Promise<void>
        continue: () => Promise<void>
      }) => {
        reviewPosts++
        if (reviewPosts === 3) {
          const response = await route.fetch({ maxRetries: 0 })
          assert.equal(response.status(), 201)
          loseReviewHistory = true
          await route.abort()
          return
        }
        await route.continue()
      })
      await findingList.first().click()
      const reviewForm = page.getByRole('group', { name: 'この所見への判断を記録' })
      for (const [judgment, status] of [['confirmed', '確認済み'], ['held', '保留'], ['dismissed', '却下']] as const) {
        await reviewForm.getByRole('combobox').selectOption(judgment)
        await reviewForm.getByLabel('根拠・補足（必須）').fill(`原典の確認 ${judgment}\n葛󠄀`)
        await reviewForm.getByRole('button', { name: '判断を記録' }).evaluate((button: HTMLButtonElement) => {
          button.click()
          button.click()
        })
        if (judgment === 'dismissed') {
          const refresh = page.getByRole('button', { name: '確認履歴を再取得' })
          await page.getByText('確認履歴を取得できませんでした。履歴を再取得してください。').waitFor()
          assert.equal(await reviewForm.getByRole('button', { name: '判断を記録' }).isDisabled(), true)
          assert.equal(reviewPosts, 3)
          await refresh.click()
        }
        await page.getByText('確認記録を保存しました。', { exact: true }).waitFor()
        assert.match(await findingList.first().textContent(), new RegExp(status))
        await page.getByLabel('所見詳細').getByText(`原典の確認 ${judgment} 葛󠄀`, { exact: true }).waitFor()
      }
      assert.equal(reviewPosts, 3)
      for (const judgment of ['confirmed', 'held', 'dismissed']) {
        await page.getByLabel('所見詳細').getByText(`原典の確認 ${judgment} 葛󠄀`, { exact: true }).waitFor()
      }

      await page.setViewportSize({ width: 390, height: 844 })
      const mobile = page.getByRole('group', { name: '作業領域' })
      await mobile.getByRole('button', { name: '原典・OCR' }).click()
      await marker.waitFor()
      await marker.click()
      await page.getByLabel('所見詳細').waitFor()
      await mobile.getByRole('button', { name: '校訂', exact: true }).click()
      const editor = page.locator('.ocr-editor-content .ProseMirror')
      await editor.fill('前後')
      // 縦書きでのキー移動方向に依存せず、対象の文字を選択する。
      const selectEditorText = async (character: string) => editor.evaluate((root: HTMLElement, target: string) => {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const offset = node.textContent?.indexOf(target) ?? -1
          if (offset < 0) continue
          const range = document.createRange()
          range.setStart(node, offset)
          range.setEnd(node, offset + target.length)
          const selection = window.getSelection()!
          selection.removeAllRanges()
          selection.addRange(range)
          return
        }
        throw new Error('選択対象の文字がありません')
      }, character)
      await selectEditorText('前')
      await page.getByTestId('mark-ruby').click()
      await page.getByLabel('「前」の読み').fill('まえ')
      await page.getByRole('button', { name: '付ける', exact: true }).click()
      const candidate = page.getByRole('button', { name: /^校訂欄に転記：舊葛/ })
      await mobile.getByRole('button', { name: '評価', exact: true }).click()
      await candidate.click()
      await page.getByText(/ルビと重なっています/).waitFor()
      await mobile.getByRole('button', { name: '校訂', exact: true }).click()
      assert.equal(await editor.locator('.siso-ruby-base').textContent(), '前')
      await selectEditorText('後')
      await mobile.getByRole('button', { name: '評価', exact: true }).click()
      await candidate.click()
      await page.getByText('読み候補を校訂欄に転記しました。').waitFor()
      assert.equal(await editor.locator('.siso-ruby-base').textContent(), '前')
      const diff = page.getByTestId('draft-diff-content')
      assert.equal(await diff.locator('del').textContent(), '後')
      assert.equal(await diff.locator('ins').textContent(), '舊葛󠄀\r\n字')
      await page.getByRole('button', { name: '元に戻す', exact: true }).click()
      assert.equal(await editor.textContent(), '前まえ後')
      await page.getByRole('button', { name: 'やり直す', exact: true }).click()
      assert.equal(await editor.textContent(), '前まえ舊葛󠄀\r\n字')
      await editor.press('Control+End')
      await mobile.getByRole('button', { name: '評価', exact: true }).click()
      await candidate.click()
      await diff.waitFor()
      assert.equal(await diff.locator('del').count(), 0)
      assert.equal(await editor.textContent(), '前まえ舊葛󠄀\r\n字舊葛󠄀\r\n字')
      await page.getByRole('button', { name: '元に戻す', exact: true }).click()
      assert.equal(await editor.textContent(), '前まえ舊葛󠄀\r\n字')
      await selectEditorText('前')
      await page.getByRole('button', { name: '注釈解除', exact: true }).click()
      await editor.locator('.siso-ruby-base').waitFor({ state: 'detached' })
      await editor.fill('統合検証の校訂本文')
      await page.getByRole('button', { name: '基礎OCRとの違い' }).click()
      await page.getByTestId('draft-diff-content').waitFor()
      const base = await api(`/api/artifacts/${main.altoId}`, {}, researcher.cookie)
      const baseVersionId = (base.body as { editorial: { headArtifactId: string } }).editorial.headArtifactId
      assert.equal((await post(`/api/artifacts/${main.altoId}/revisions`, {
        text: '別の研究者が保存した本文', baseVersionId,
      }, owner.cookie)).status, 201)
      await page.getByTestId('save-button').click()
      await page.getByText(/あなたの入力内容は消えていません/).waitFor()
      assert.equal(await editor.textContent(), '統合検証の校訂本文')
      await page.getByRole('button', { name: '最新の校訂版を読み込む' }).click()
      await page.getByText(/右のあなたの入力は残っています/).waitFor()
      await page.getByTestId('save-button').click()
      await page.getByText(/新しい校訂版として保存しました/).waitFor()
      await page.getByTestId('adopt-open-button').click()
      await page.getByTestId('adopt-confirm-button').click()
      await page.getByText(/採用済み（第3版として/).waitFor()
      const adopted = await api(`/api/sources/${main.sourceId}/revisions/3`, {}, researcher.cookie)
      assert.equal(adopted.status, 200)
      assert.equal((adopted.body as { body: string }).body, '統合検証の校訂本文')

      await page.setViewportSize({ width: 1280, height: 900 })
      await page.getByRole('button', { name: '原典画像', exact: true }).click()
      await page.getByRole('button', { name: '矩形を選択', exact: true }).click()
      await marker.scrollIntoViewIfNeeded()
      const lastBox = await marker.boundingBox()
      assert.ok(lastBox)
      await page.mouse.move(lastBox.x, lastBox.y)
      await page.mouse.down()
      await page.mouse.move(lastBox.x + lastBox.width, lastBox.y + lastBox.height, { steps: 6 })
      await page.mouse.up()
      await manual.waitFor()

      // 同じ画面で履歴ナビゲーションによる原典の切り替えを検証する。
      await page.evaluate((query: string) => {
        const state = { ...window.history.state, position: window.history.state.position + 1 }
        window.history.pushState(state, '', query)
        window.dispatchEvent(new PopStateEvent('popstate', { state }))
      }, `?id=${memberSource.sourceId}&artifact=${memberSource.altoId}`)
      await page.getByRole('heading', { name: '一般史料M', exact: true }).waitFor()
      await viewer.waitFor()
      assert.equal(await manual.count(), 0)
    } finally {
      await browser.close()
    }
  })

  // 独立検証: 開始POSTはサーバーが受理するがブラウザだけが応答を受け取れないケース（C1-05の再送禁止）
  await t.test('開始POSTの応答喪失時にUIが不確実状態となり自動再送せずGET照合で既存Runを確認できる', {
    skip: process.env.SISO_QA07_BROWSER !== '1',
    timeout: 180_000,
  }, async () => {
    // この時点ではキューWorkerは停止済み（Run・Job登録と課金前の状態を確定的に観測する）
    if (workerRunner) { await workerRunner.stop(); workerRunner = undefined }
    const lossSource = await seedOcrSource('開始POST応答喪失の検証', 'researcher')
    const budgetBefore = (await adminPool.query<{ reserved_cents: number; used_cents: number }>(
      'select reserved_cents, used_cents from siso.budgets where id = $1', [budgetId],
    )).rows[0]
    const { chromium } = createRequire(join(webRoot, 'package.json'))('playwright-core')
    const browser = await chromium.launch({ channel: 'msedge', headless: true })
    const historyApiPath = historyPath(lossSource)
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      page.setDefaultTimeout(30_000)
      await page.context().addCookies(researcher.cookie.split('; ').map(pair => {
        const split = pair.indexOf('=')
        return { name: pair.slice(0, split), value: pair.slice(split + 1), url: origin }
      }))
      let startPostCount = 0
      let upstreamStatus = 0
      let createdRunId = ''
      let historyGetCount = 0
      let externalRequests = 0
      await page.route('**/*', async (route: {
        request(): { url(): string; method(): string }
        fetch(): Promise<{ status(): number; json(): Promise<Record<string, unknown>> }>
        abort(errorCode?: string): Promise<void>
        continue(): Promise<void>
      }) => {
        const url = new URL(route.request().url())
        if (url.origin !== origin) {
          externalRequests++
          await route.abort()
          return
        }
        if (route.request().method() === 'POST' && url.pathname === `/api/sources/${lossSource.sourceId}/evaluation-runs` && !url.search) {
          startPostCount++
          // サーバーには実際に受理させ（Run・Jobは登録される）、その応答だけをブラウザへ届けず接続切断にする
          const upstream = await route.fetch()
          upstreamStatus = upstream.status()
          if (upstreamStatus === 201) createdRunId = String((await upstream.json()).id ?? '')
          await route.abort('connectionreset')
          return
        }
        if (route.request().method() === 'GET' && url.pathname === `/api/sources/${lossSource.sourceId}/evaluation-runs`) {
          historyGetCount++
        }
        await route.continue()
      })

      await page.goto(`${origin}/ocr-review?id=${lossSource.sourceId}&artifact=${lossSource.altoId}`)
      await page.getByRole('button', { name: '原典画像', exact: true }).click()
      await page.getByLabel('ALTO行').selectOption('line_1')
      await page.getByRole('button', { name: '評価対象を確認する' }).click()
      await page.getByRole('region', { name: '評価開始前の確認' }).getByText('葛字', { exact: false }).waitFor()
      await page.getByRole('button', { name: '評価を開始する' }).click()

      // 3. ブラウザには応答が届かず、4. UIが不確実状態になり開始系ボタンが無効化される
      await page.getByRole('alert')
        .filter({ hasText: '評価が受け付けられたか確認できません。再送せず、評価履歴から該当する実行を確認してください。' })
        .waitFor()
      assert.equal(upstreamStatus, 201, '開始POST自体はサーバーで正常に受理されていること')
      assert.ok(createdRunId, 'サーバー側でRun IDが発行されていること')
      const startButton = page.getByRole('button', { name: '評価を開始する' })
      assert.equal(await startButton.isDisabled(), true)
      assert.equal(await page.getByRole('button', { name: '評価対象を確認する' }).isDisabled(), true)
      assert.equal(new URL(page.url()).searchParams.get('evaluation'), null, '応答喪失のためブラウザは新Run IDをURLへ確定できない')

      // 1・2. サーバー受理済みの Run と Graphile Job が1件ずつ登録され、未送信のため Attempt・課金は発生していない
      const runRows = (await adminPool.query<{ id: string; budget_id: string; status: string }>(
        "select id, budget_id, status from siso.runs where source_id = $1 and kind = 'ocr_evaluate'", [lossSource.sourceId],
      )).rows
      assert.equal(runRows.length, 1)
      assert.equal(runRows[0].id, createdRunId)
      assert.equal(runRows[0].budget_id, budgetId)
      assert.equal(runRows[0].status, 'pending')
      const jobs = (await adminPool.query<{ n: number }>(
        "select count(*)::int as n from graphile_worker.jobs where task_identifier = 'ocr:evaluate' and key = $1",
        [`ocr_evaluate:${createdRunId}`],
      )).rows
      assert.equal(jobs[0].n, 1, '既存Runに対応する評価Jobが登録されていること')
      assert.equal(Number((await adminPool.query('select count(*) n from siso.attempts where run_id = $1', [createdRunId])).rows[0].n), 0)
      assert.deepEqual(
        (await adminPool.query('select reserved_cents, used_cents from siso.budgets where id = $1', [budgetId])).rows[0],
        budgetBefore,
      )

      // 5. 待機しても開始POSTは自動再送されない（GETによる履歴再取得は行われる）
      await delay(3000)
      assert.equal(startPostCount, 1, '応答喪失後に開始POSTが自動再送されないこと')
      assert.ok(historyGetCount >= 1, '不確実状態の後に評価履歴のGET再取得が行われること')

      // 6. GETによる履歴・Run詳細の再取得で既存Runを確認できる（新しいRunは作られない）
      const history = await api(historyApiPath, {}, researcher.cookie)
      assert.equal(history.status, 200)
      const historyRuns = (history.body as { runs: { id: string }[] }).runs
      assert.deepEqual(historyRuns.map(row => row.id), [createdRunId])
      await page.getByRole('button', { name: '履歴を更新' }).click()
      const historySection = page.locator('section.evaluation', { hasText: 'AI評価履歴' })
      await historySection.getByText('実行待ち', { exact: false }).first().waitFor()
      await page.getByRole('link', { name: '実行履歴の詳細', exact: true }).click()
      const progress = page.getByRole('region', { name: '評価の実行状態' })
      await progress.getByText('実行待ち', { exact: true }).waitFor()
      assert.equal(new URL(page.url()).searchParams.get('evaluation'), createdRunId)
      assert.equal(startPostCount, 1, '履歴・詳細の再取得で開始POSTは発生しないこと')

      // 7. 既存JobをWorkerで処理してもRun・Attempt・課金は重複せず1回に収まる
      workerRunner = await startRunner()
      const done = await waitRunSucceeded(createdRunId)
      assert.equal(done.attempts.length, 1)
      assert.equal(Number((await adminPool.query("select count(*) n from siso.runs where source_id = $1 and kind = 'ocr_evaluate'", [lossSource.sourceId])).rows[0].n), 1)
      assert.equal(Number((await adminPool.query('select count(*) n from siso.attempts where run_id = $1', [createdRunId])).rows[0].n), 1)
      const budgetAfter = (await adminPool.query<{ reserved_cents: number; used_cents: number }>(
        'select reserved_cents, used_cents from siso.budgets where id = $1', [budgetId],
      )).rows[0]
      assert.equal(budgetAfter.reserved_cents, budgetBefore.reserved_cents)
      assert.equal(budgetAfter.used_cents - budgetBefore.used_cents, 5, '既存Runの1回分のモック費用だけ精算されること')
      assert.equal(startPostCount, 1)
      assert.equal(externalRequests, 0)
    } finally {
      if (workerRunner) { await workerRunner.stop().catch(() => {}); workerRunner = undefined }
      await browser.close()
    }
  })
})
