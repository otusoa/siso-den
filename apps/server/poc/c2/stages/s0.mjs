import net from 'node:net'
import fs from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { makePools, assertPoolIdentity, runNamedTests, stubControl, saveEvidence, readEvidence } from '../src/lib.mjs'
import { seedSyntheticBase } from '../src/fixtures.mjs'
import { createEvaluationTask } from '../../../src/worker/evaluation-task.ts'
import { createLocalEvaluationMock } from '../../../src/worker/evaluation-mock.ts'

const hostFacts = JSON.parse(fs.readFileSync('/evidence/s0-host-facts.json', 'utf8'))
const pools = makePools()
const cases = []

// 1. ネットワーク構成とポート非公開
cases.push({ name: 'internal:trueネットワークに3コンテナのみが接続され、DB/stubのホスト公開ポートがない', run: async () => {
  assert.equal(hostFacts.network.internal, true)
  assert.equal(hostFacts.network.attachedContainers.length, 3)
  for (const c of hostFacts.containers) {
    assert.deepEqual(c.networks, ['siso-c2-poc_internal'])
    assert.deepEqual(c.publishedBindings, {})
  }
  return { networkId: hostFacts.network.id, subnets: hostFacts.network.ipamSubnets }
} })

// 2. コンテナ外egress試験（ホスト側で実行済みのdb/stub結果＋このworkerコンテナ内からの実測）
cases.push({ name: '外部egressが遮断されデフォルト経路が存在しない', run: async () => {
  assert.match(hostFacts.externalEgressTests.db, /TCP_BLOCKED/)
  assert.match(hostFacts.externalEgressTests.stub, /TCP_(BLOCKED|TIMEOUT)/)
  const workerEgress = await new Promise((resolve) => {
    const s = net.connect({ host: '1.1.1.1', port: 443 })
    const timer = setTimeout(() => { s.destroy(); resolve('TCP_TIMEOUT_NO_EGRESS') }, 1500)
    s.on('connect', () => { clearTimeout(timer); s.destroy(); resolve('TCP_OPEN_UNEXPECTED') })
    s.on('error', (e) => { clearTimeout(timer); resolve(`TCP_BLOCKED_${e.code}`) })
  })
  const routes = fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1).filter(Boolean).filter((l) => l.trim().split(/\s+/)[1] === '00000000').length
  assert.notEqual(workerEgress, 'TCP_OPEN_UNEXPECTED')
  assert.equal(routes, 0)
  return { workerTcpToExternalIp: workerEgress, workerDefaultIpv4Routes: routes, db: hostFacts.externalEgressTests.db, stub: hostFacts.externalEgressTests.stub.split('\n')[0] }
} })

// 3. 内部ネットワーク内通信のみ成功
cases.push({ name: 'internal network内でstubとPostgreSQLに到達できる', run: async () => {
  const health = await fetch(`${process.env.C2_STUB_ORIGIN}/__health`).then((r) => r.json())
  assert.equal(health.ok, true)
  const adminId = await assertPoolIdentity(pools.admin, 'c2_admin')
  const appId = await assertPoolIdentity(pools.app, 'c2_app')
  const dbs = (await pools.admin.query('select datname from pg_database order by 1')).rows.map((r) => r.datname)
  assert.ok(!dbs.includes('siso'), `製品DB名が存在しないこと: ${dbs}`)
  assert.ok(!dbs.some((d) => d.startsWith('siso_qa')), 'QA DB名が存在しないこと')
  assert.ok(!dbs.some((d) => d === 'siso_poc'), 'PoC旧DBが存在しないこと')
  return { dbIdentities: { admin: adminId, app: appId }, databasesInCluster: dbs }
} })

// 4. DBアプリロールの最小権限と不変性
cases.push({ name: 'c2_appはArtifact本文・権利不変版・Preview不変列・キュー直接操作を変更できない', run: async () => {
  const base = await seedSyntheticBase(pools.admin, { tag: 's0_perm' })
  // 事前に権利版とPreviewをadminで挿入
  await pools.admin.query(`insert into c2_poc.rights_revisions (subject_key, revision_no, rules, evidence, content_sha256, created_by) values ($1,1,'[]'::jsonb,'[]'::jsonb,$2,'owner-test')`, [`source:${base.sourceId}`, 'a'.repeat(64)])
  const digest = createHash('sha256').update(randomUUID()).digest('hex')
  await pools.admin.query(`insert into c2_poc.previews (id, preview_digest, payload_digest, immutable, expires_at) values (gen_random_uuid(),$1,'p','{}'::jsonb, now() + interval '15 minutes')`, [digest])
  const errOf = async (fn) => { try { await fn(); return null } catch (e) { return `${e.code}: ${e.message.split('\n')[0]}` } }
  const artifactUpdate = await errOf(() => pools.app.query(`update siso.artifacts set body='{}'::jsonb where source_id=$1`, [base.sourceId]))
  const rightsUpdate = await errOf(() => pools.app.query(`update c2_poc.rights_revisions set rules='[]'::jsonb`))
  const rightsDelete = await errOf(() => pools.app.query(`delete from c2_poc.rights_revisions`))
  const previewImmutableUpdate = await errOf(() => pools.app.query(`update c2_poc.previews set payload_digest='x'`))
  const previewConsentColumnAllowed = await pools.app.query(`update c2_poc.previews set idempotency_key = idempotency_key where false`).then(() => 'column_grant_ok', (e) => e.message)
  const directAddJob = await errOf(() => pools.app.query(`select graphile_worker.add_job('evil', '{}'::json)`))
  assert.match(artifactUpdate, /42501/)
  assert.match(rightsUpdate, /42501/)
  assert.match(rightsDelete, /42501/)
  assert.match(previewImmutableUpdate, /42501/)
  assert.equal(previewConsentColumnAllowed, 'column_grant_ok')
  assert.match(directAddJob || '', /42501|permission denied/)
  return { artifactUpdate, rightsUpdate, rightsDelete, previewImmutableUpdate, previewConsentColumnAllowed, directAddJob }
} })

// 5. stub受信記録（本文・秘密を永続ログに残さない）
let statsBeforeStub
cases.push({ name: 'stubはhash・件数・header名のみ永続記録し、本文・Bearerを永続ログに残さない', run: async () => {
  statsBeforeStub = (await stubControl('/__control/stats')).total
  const marker = 'S0_CANARY_BODY_DO_NOT_LOG_12345'
  const res = await fetch(`${process.env.C2_STUB_ORIGIN}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.C2_DUMMY_BEARER}` },
    body: JSON.stringify({ model: 'c2-model-a', probe: marker }),
  })
  assert.equal(res.status, 200)
  await res.text()
  const stats = await stubControl('/__control/stats')
  assert.equal(stats.total, statsBeforeStub + 1)
  const line = fs.readFileSync('/evidence/stub-receiver-ledger.ndjson', 'utf8').trim().split('\n').pop()
  assert.ok(!line.includes(marker), '本文canaryが永続ledgerに含まれていないこと')
  assert.ok(!line.includes(process.env.C2_DUMMY_BEARER), 'Bearer値が永続ledgerに含まれていないこと')
  const rec = JSON.parse(line)
  assert.equal(rec.bodySha256.length, 64)
  assert.equal(rec.hasAuthorization, true)
  assert.ok(rec.headerNames.includes('authorization'))
  return { receivedDelta: stats.total - statsBeforeStub, persistedEntry: rec }
} })

// 6. C1製品Workerモック固定（ダミーProvider環境変数が設定されている状態で）
cases.push({ name: 'C1製品評価Taskはダミー実Provider設定・fetch監視下でもmock-onlyで外部通信0件', run: async () => {
  const indexSrc = fs.readFileSync('/mnt/host/c/Users/otuso/pull-request/siso-den/apps/server/src/worker/index.ts', 'utf8')
  assert.ok(indexSrc.includes('createLocalEvaluationMock()'), 'index.tsがcreateLocalEvaluationMock固定であること')
  assert.ok(!indexSrc.includes('createProviderEvaluationBoundary'), '製品Worker index.tsにProvider bridgeが組み込まれていないこと')

  const base = await seedSyntheticBase(pools.admin, { tag: 's0_c1mock', budgetLimitCents: 50 })
  const makeRun = async (suffix) => (await pools.admin.query(
    `insert into siso.runs (kind, source_id, input_version, original_file_id, budget_id, status, created_by, result) values ('ocr_evaluate',$1,1,$2,$3,'pending',$4,$5) returning id`,
    [base.sourceId, base.original.id, base.budget.id, base.actorId, JSON.stringify(base.manifest)],
  )).rows[0].id

  let externalFetchCalls = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const u = String(input)
    if (!u.startsWith('http://stub:8080')) externalFetchCalls += 1
    return originalFetch(input, init)
  }
  const task = createEvaluationTask({ pool: pools.app, mock: createLocalEvaluationMock() })
  const stubBefore = (await stubControl('/__control/stats')).total
  try {
    // (a) mock有効時：ローカルモックで完了、外部HTTP 0
    process.env.SISO_EVALUATION_MOCK_ENABLED = 'true'
    const runOk = await makeRun('ok')
    await task({ runId: runOk }, { abortSignal: new AbortController().signal })
    const r1 = (await pools.admin.query('select status from siso.runs where id=$1', [runOk])).rows[0]
    assert.equal(r1.status, 'succeeded')

    // (b) mock無効時：MOONSHOT_API_KEY等ダミー実設定があっても transfer_denied で拒否、予約0・外部HTTP 0
    delete process.env.SISO_EVALUATION_MOCK_ENABLED
    const runDeny = await makeRun('deny')
    await task({ runId: runDeny }, { abortSignal: new AbortController().signal })
    const r2 = (await pools.admin.query(`select status, result from siso.runs where id=$1`, [runDeny])).rows[0]
    assert.equal(r2.status, 'failed')
    assert.ok(JSON.stringify(r2.result).includes('transfer_denied'))
  } finally {
    globalThis.fetch = originalFetch
  }
  const stubAfter = (await stubControl('/__control/stats')).total
  const budgetAfter = (await pools.admin.query('select reserved_cents, used_cents from siso.budgets where id=$1', [base.budget.id])).rows[0]
  assert.equal(externalFetchCalls, 0)
  assert.equal(stubAfter - stubBefore, 0)
  assert.equal(budgetAfter.reserved_cents, 0)
  return { runMockEnabled: 'succeeded', runMockDisabled: 'failed(transfer_denied)', externalFetchCalls, stubReceivedDelta: stubAfter - stubBefore, budgetAfter }
} })

const suite = await runNamedTests('S0', cases)
await pools.admin.end()
await pools.app.end()
const allPass = suite.status === 'pass'
const evidence = await saveEvidence('S0', {
  gitHead: hostFacts.git.head,
  gitBranch: hostFacts.git.branch,
  fixtureIds: ['synthetic:s0_perm', 'synthetic:s0_c1mock', 'synthetic:namespace-general-only (許諾実史料は権利根拠未確認のためnot-run)'],
  commands: [
    'docker compose -f apps/server/poc/c2/compose.yaml up -d --wait db stub worker',
    'product migrations 0000..0002 applied to dedicated DB siso_c2_poc + makeWorkerUtils.migrate() + bootstrap.sql',
    'node stages/s0-host-check.mjs (host)',
    'docker compose exec -T worker node --experimental-strip-types .../stages/s0.mjs',
  ],
  environment: { container: 'siso-c2-poc-worker-1', db: 'siso_c2_poc', network: hostFacts.network.name, hostFacts },
  expectations: { egressBlocked: true, stubInternalOnly: true, c1MockOnly: true, productOrQaDbWrites: 0, appRoleImmutableProtection: true },
  suite,
  stubReceived: { observedTotalAfterS0: statsBeforeStub + 1 },
  dbWriteScope: 'siso_c2_poc のみ（管理ロールc2_adminと業務ロールc2_appの操作範囲をテスト）',
  verdict: allPass ? 'pass' : 'fail',
  proceedToNextStage: allPass,
})
console.log(JSON.stringify({ stage: 'S0', status: evidence.verdict, passed: suite.passed, failed: suite.failed, details: suite.results.map((r) => ({ name: r.name, status: r.status, error: r.error })) }, null, 2))
process.exit(allPass ? 0 : 1)
