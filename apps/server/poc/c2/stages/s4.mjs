import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { makePools, readEvidence, saveEvidence, runNamedTests, stubControl } from '../src/lib.mjs'
import { seedSyntheticBase } from '../src/fixtures.mjs'
import { insertRightsRevision } from '../src/rights.mjs'
import { insertProfileRevision } from '../src/provider-profile.mjs'
import { ensureAccountForBudget } from '../src/budget-safe.mjs'
import { PREVIEW_TTL_MS, createPreview, confirmPreview, getPreviewStatus, makeC2ProfileBody } from '../src/c2-service.mjs'
import { canonicalDigest } from '../src/canon.mjs'

const s3 = readEvidence('S3')
assert.equal(s3.verdict, 'pass')
const pools = makePools()
const admin = pools.admin
const app = pools.app

const evFuture = () => [{ id: 'ev1', basis: 'explicit-permission', sourceUri: 'https://evidence.invalid/c2', verifiedAtMs: Date.now() - 1000, reviewDueAtMs: Date.now() + 3_600_000 }]

async function makeFixture(tag, opts = {}) {
  const base = await seedSyntheticBase(admin, { tag, visibility: opts.visibility || 'researcher', role: opts.role || 'researcher' })
  const profileKey = `prof-${base.tag}`
  const prof = await insertProfileRevision({ id: base.ownerId, pool: admin }, admin, makeC2ProfileBody(profileKey, 'c2-model-a', opts.profileOverrides || {}))
  assert.equal(prof.ok, true)
  await insertRightsRevision(admin, {
    subjectKey: `source:${base.sourceId}`,
    rules: [{ action: 'external-ai-transfer', effect: opts.rightsProhibit ? 'prohibit' : 'permit', evidenceIds: ['ev1'], providerIds: [profileKey] }],
    evidence: evFuture(),
  })
  const accountLabel = `c2:acct:${base.tag}`
  await ensureAccountForBudget(admin, { label: accountLabel, limitCents: opts.budgetLimitCents ?? 1000 })
  const priceScope = `price-scope-${base.tag}`
  await admin.query(`insert into c2_poc.price_master_current (scope, version) values ($1,'price-v1')`, [priceScope])
  const mkPreview = async (over = {}) => createPreview(app, base.actorId, {
    sourceId: base.sourceId,
    inputVersion: 1,
    ocrRunId: base.ocrRunId,
    profileKey,
    purpose: 'ocr_evaluate',
    priceScope,
    budgetAccountLabel: accountLabel,
    budgetLimitCents: opts.budgetLimitCents ?? 1000,
    maxRequestCents: 100,
    targets: [{ lineId: 'line-1', page: 1 }],
    ...over,
  })
  return { base, profileKey, accountLabel, priceScope, mkPreview }
}

const countRunsForPreview = async (previewId) =>
  (await admin.query(`select count(*)::int as c from siso.runs where result is not null and left(result,1)='{' and (result::jsonb->>'c2PreviewId') = $1`, [previewId])).rows[0].c
const countJobsForRun = async (runId) =>
  (await admin.query(`select count(*)::int as c from graphile_worker._private_jobs where payload->>'runId' = $1`, [runId])).rows[0].c

const cases = []

cases.push({ name: 'Preview生成：サーバー側固定入力・15分TTL・表示DTOにBase64/Evidenceがなく、クライアント本文/Base64/digestは拒否', run: async () => {
  assert.equal(PREVIEW_TTL_MS, 15 * 60 * 1000)
  const fx = await makeFixture('s4_base')
  const pv = await fx.mkPreview()
  assert.equal(pv.status, 201, JSON.stringify(pv))
  assert.ok(Math.abs((new Date(pv.expiresAt) - new Date(pv.createdAt)) - PREVIEW_TTL_MS) < 1500)
  const disp = JSON.stringify(pv.display)
  assert.ok(!disp.includes('imageBase64') && !disp.includes('AAAA')) // 画像Base64非含有
  assert.ok(pv.display.regions[0].text.includes('潮の香り'))

  // クライアントからの本文・Base64・digest上書きはstrict拒否
  for (const badExtra of [{ text: 'client forged' }, { imageBase64: 'AAAA' }, { payloadDigest: '0'.repeat(64) }]) {
    const r = await createPreview(app, fx.base.actorId, {
      sourceId: fx.base.sourceId, inputVersion: 1, ocrRunId: fx.base.ocrRunId, profileKey: fx.profileKey, purpose: 'ocr_evaluate', priceScope: fx.priceScope, budgetAccountLabel: fx.accountLabel, budgetLimitCents: 1000, maxRequestCents: 100, targets: [{ lineId: 'line-1', page: 1 }], ...badExtra,
    })
    assert.equal(r.status, 400)
    assert.equal(r.code, 'INVALID_REQUEST')
  }
  return { previewId: pv.previewId, ttlMs: PREVIEW_TTL_MS, clientForgeryRejected: 3 }
} })

cases.push({ name: 'DB権限・トリガー：アプリロール/管理者ともPreview不変列を書き換えられず、DELETEもできない', run: async () => {
  const fx = await makeFixture('s4_immut')
  const pv = await fx.mkPreview()
  const errOf = async (fn) => { try { await fn(); return null } catch (e) { return e.message } }
  const appCol = await errOf(() => app.query(`update c2_poc.previews set payload_digest='x' where id=$1`, [pv.previewId]))
  const appDigest = await errOf(() => app.query(`update c2_poc.previews set preview_digest=$2 where id=$1`, [pv.previewId, '1'.repeat(64)]))
  const adminTrigger = await errOf(() => admin.query(`update c2_poc.previews set immutable = jsonb_set(immutable,'{modelId}','"evil"') where id=$1`, [pv.previewId]))
  const adminExpires = await errOf(() => admin.query(`update c2_poc.previews set expires_at = now() + interval '1 day' where id=$1`, [pv.previewId]))
  const del = await errOf(() => app.query(`delete from c2_poc.previews where id=$1`, [pv.previewId]))
  for (const m of [appCol, appDigest, del]) assert.match(m || '', /permission denied|42501/)
  assert.match(adminTrigger || '', /c2_preview_immutable_columns_changed/)
  assert.match(adminExpires || '', /c2_preview_immutable_columns_changed/)
  const st = await getPreviewStatus(app, pv.previewId)
  assert.equal(st.consumed, false)
  return { appColumnUpdateBlocked: true, adminTriggerBlocked: true, deleteBlocked: true }
} })

cases.push({ name: '正常Consent Confirm：Consent消費・Run・Graphile Job・予算予約が同一Txで1回だけ作られる', run: async () => {
  const fx = await makeFixture('s4_ok')
  const pv = await fx.mkPreview()
  const beforeStub = (await stubControl('/__control/stats')).total
  const r = await confirmPreview(app, { previewId: pv.previewId, actorId: fx.base.actorId, presentedDigest: pv.previewDigest, consentAccepted: true })
  assert.equal(r.status, 201, JSON.stringify(r))
  assert.equal(await countJobsForRun(r.runId), 1)
  assert.equal(await countRunsForPreview(pv.previewId), 1)
  const st = await getPreviewStatus(app, pv.previewId)
  assert.equal(st.consumed, true)
  assert.equal(st.consumedRunId, r.runId)
  const resRows = (await admin.query(`select * from c2_poc.budget_reservations where run_id=$1`, [r.runId])).rows
  assert.equal(resRows.length, 1)
  assert.equal(resRows[0].state, 'reserved')
  const acc = (await admin.query(`select * from c2_poc.budget_accounts where label=$1`, [fx.accountLabel])).rows[0]
  assert.equal(acc.reserved_cents, resRows[0].reserved_cents)
  assert.equal(acc.spent_cents, 0)

  // runs.resultを書き換えてもPreviewの唯一の正本ではないことを確認
  await admin.query(`update siso.runs set result='mutated-backpointer' where id=$1`, [r.runId])
  const pBody = (await admin.query(`select preview_digest from c2_poc.previews where id=$1`, [pv.previewId])).rows[0]
  assert.equal(pBody.preview_digest, pv.previewDigest)
  assert.equal((await stubControl('/__control/stats')).total, beforeStub, 'Confirm自体では外部HTTPを送らないこと')
  return { runId: r.runId, jobCount: 1, reservationState: 'reserved', consumedOnce: true }
} })

cases.push({ name: '10要素変更（Confirm経路）：1原典〜10価格版の各変更・クライアント改変で旧Consentは使えず新規Run/消費0', run: async () => {
  const out = []
  const runCase = async (label, mutateFn) => {
    const fx = await makeFixture(`s4_mut`)
    const pv = await fx.mkPreview()
    const extraInput = (await mutateFn(fx, pv)) || {}
    const r = await confirmPreview(app, { previewId: pv.previewId, actorId: fx.base.actorId, presentedDigest: pv.previewDigest, consentAccepted: true, ...extraInput })
    assert.notEqual(r.status, 201, `${label}: 変更後の旧PreviewでConfirmが通ってしまった`)
    assert.equal(await countRunsForPreview(pv.previewId), 0, `${label}: Runが残った`)
    const st = await getPreviewStatus(app, pv.previewId)
    assert.equal(st.consumed, false, `${label}: Previewが消費された`)
    out.push({ item: label, confirmStatus: r.status, code: r.code, runsCreated: 0 })
  }

  // 1. 原典
  await runCase('1-original', async (fx) => { await admin.query(`update siso.original_files set sha256=$2 where id=$1`, [fx.base.original.id, 'f'.repeat(64)]) })
  // 2. OCR Artifact（rawの本文hash変化）
  await runCase('2-ocr-artifact', async (fx) => { await admin.query(`update siso.artifacts set body = jsonb_set(body, '{tampered}', 'true'::jsonb) where id=$1`, [fx.base.raw.id]) })
  // 3. 対象領域（ALTO行rect変更 ＋ Confirmでの領域上書き試行は個別にも検証）
  await runCase('3-region', async (fx) => {
    const alt = (await admin.query(`select body from siso.artifacts where id=$1`, [fx.base.alto.id])).rows[0].body
    alt.lines[0].rect = [0, 0, 10, 10]
    await admin.query(`update siso.artifacts set body=$2::jsonb where id=$1`, [fx.base.alto.id, JSON.stringify(alt)])
    const rOverride = await confirmPreview(app, { previewId: '00000000-0000-0000-0000-000000000000', actorId: fx.base.actorId, presentedDigest: 'x', consentAccepted: true, targets: [{ rect: [9, 9, 9, 9], page: 1 }] })
    assert.equal(rOverride.status, 400)
    return {}
  })
  // 4. OCR文字列
  await runCase('4-ocr-text', async (fx) => {
    const alt = (await admin.query(`select body from siso.artifacts where id=$1`, [fx.base.alto.id])).rows[0].body
    alt.lines[0].text = '改ざんされたOCR文字列'
    await admin.query(`update siso.artifacts set body=$2::jsonb where id=$1`, [fx.base.alto.id, JSON.stringify(alt)])
  })
  // 5. Provider（Confirmへのprovider差し込み拒否）
  await runCase('5-provider', async () => ({ provider: 'other-provider' }))
  // 6. model（新しいProfile版でmodel変更）
  await runCase('6-model', async (fx) => {
    await insertProfileRevision({ id: fx.base.ownerId, pool: admin }, admin, makeC2ProfileBody(fx.profileKey, 'c2-model-CHANGED'))
  })
  // 7. purpose（Confirmへのpurpose差し込み拒否）
  await runCase('7-purpose', async () => ({ purpose: 'translation' }))
  // 8. Rights Revision（新しい版の発行）
  await runCase('8-rights-revision', async (fx) => {
    await insertRightsRevision(admin, { subjectKey: `source:${fx.base.sourceId}`, rules: [{ action: 'external-ai-transfer', effect: 'permit', evidenceIds: ['ev1'], providerIds: [fx.profileKey] }], evidence: evFuture() })
  })
  // 9. Provider Profile Revision（同一モデルの条件変更でも新版なら再同意）
  await runCase('9-profile-revision', async (fx) => {
    const b = makeC2ProfileBody(fx.profileKey, 'c2-model-a', { note: 'new revision' })
    await insertProfileRevision({ id: fx.base.ownerId, pool: admin }, admin, b)
  })
  // 10. Price Master Revision
  await runCase('10-price-revision', async (fx) => {
    const v = `price-${randomUUID().slice(0, 8)}`
    await admin.query(`insert into c2_poc.price_master_revisions (version, body) values ($1,$2::jsonb)`, [v, JSON.stringify({ fixedEstimateCents: 6 })])
    await admin.query(`update c2_poc.price_master_current set version=$2 where scope=$1`, [fx.priceScope, v])
  })
  assert.equal(out.length, 10)
  return out
} })

cases.push({ name: 'Preview TTL 15分超過・期限境界ではConfirm拒否・新Preview要求', run: async () => {
  const fx = await makeFixture('s4_ttl')
  const pv = await fx.mkPreview()
  const imm = (await admin.query(`select immutable from c2_poc.previews where id=$1`, [pv.previewId])).rows[0].immutable
  // 期限切れとして別ID・新digestで挿入（createdAtを変えてdigest一意化）
  const pastIso = new Date(Date.now() - 60_000).toISOString()
  const expiredImm = { ...imm, expiresAt: pastIso }
  const expDigest = canonicalDigest(expiredImm)
  const ins = await admin.query(`insert into c2_poc.previews (preview_digest, payload_digest, immutable, expires_at) values ($1,$2,$3::jsonb,$4) returning id`, [expDigest, canonicalDigest(expiredImm.h4Dto), JSON.stringify(expiredImm), pastIso])
  const rExp = await confirmPreview(app, { previewId: ins.rows[0].id, actorId: fx.base.actorId, presentedDigest: expDigest, consentAccepted: true })
  assert.equal(rExp.status, 410)
  assert.equal(rExp.code, 'PREVIEW_EXPIRED')
  assert.equal(await countRunsForPreview(ins.rows[0].id), 0)

  // 超短期限の境界：作成直後は未期限、待機後の条件付きUPDATEで期限切れ消費が拒否される
  const shortIso = new Date(Date.now() + 1200).toISOString()
  const shortImm = { ...imm, expiresAt: shortIso }
  const shortDigest = canonicalDigest(shortImm)
  const ins2 = await admin.query(`insert into c2_poc.previews (preview_digest, payload_digest, immutable, expires_at) values ($1,$2,$3::jsonb,$4) returning id`, [shortDigest, canonicalDigest(shortImm.h4Dto), JSON.stringify(shortImm), shortIso])
  await new Promise((res) => setTimeout(res, 1700))
  const rShort = await confirmPreview(app, { previewId: ins2.rows[0].id, actorId: fx.base.actorId, presentedDigest: shortDigest, consentAccepted: true })
  assert.ok(rShort.status !== 201)
  assert.equal(await countRunsForPreview(ins2.rows[0].id), 0)
  return { expiredConfirmStatus: rExp.status, shortExpiryConfirmStatus: rShort.status, runsCreated: 0 }
} })

cases.push({ name: 'N並行Confirm（20並行）：Run/Job/予約/Consent消費は最大1回、敗者は全て409', run: async () => {
  const fx = await makeFixture('s4_race')
  const pv = await fx.mkPreview()
  const N = 20
  const results = await Promise.all(Array.from({ length: N }, () => confirmPreview(app, { previewId: pv.previewId, actorId: fx.base.actorId, presentedDigest: pv.previewDigest, consentAccepted: true })))
  const winners = results.filter((r) => r.status === 201)
  const losers = results.filter((r) => r.status !== 201)
  assert.equal(winners.length, 1, `勝者が1ではない: ${JSON.stringify(results.map((r) => r.status))}`)
  assert.equal(losers.length, N - 1)
  for (const l of losers) assert.equal(l.status, 409, `敗者が409以外: ${JSON.stringify(l)}`)

  const runId = winners[0].runId
  assert.equal(await countRunsForPreview(pv.previewId), 1)
  assert.equal(await countJobsForRun(runId), 1)
  const resCnt = (await admin.query(`select count(*)::int as c from c2_poc.budget_reservations where run_id=$1`, [runId])).rows[0].c
  assert.equal(resCnt, 1)
  const ledgerReserveCnt = (await admin.query(`select count(*)::int as c from c2_poc.budget_ledger where kind='reserve' and idempotency_key=$1`, [`reserve:${runId}`])).rows[0].c
  assert.equal(ledgerReserveCnt, 1)
  const acc = (await admin.query(`select reserved_cents from c2_poc.budget_accounts where label=$1`, [fx.accountLabel])).rows[0]
  assert.equal(acc.reserved_cents, 5)
  const dec = (await admin.query(`select count(*)::int as c from c2_poc.decisions where preview_id=$1 and stage='confirm' and allowed=true`, [pv.previewId])).rows[0].c
  assert.equal(dec, 1)
  return { parallelCount: N, winners: winners.length, losers409: losers.length, runs: 1, jobs: 1, reservations: 1, ledgerReserveEvents: 1, accountReservedCents: acc.reserved_cents }
} })

cases.push({ name: 'Confirm応答喪失：POST再送は基本409、GETで消費先Runを照合。冪等キー付き再試行も同じRunのみ', run: async () => {
  const fx = await makeFixture('s4_loss')
  const pv = await fx.mkPreview()
  const idem = `idem-${randomUUID()}`
  const r1 = await confirmPreview(app, { previewId: pv.previewId, actorId: fx.base.actorId, presentedDigest: pv.previewDigest, consentAccepted: true, idempotencyKey: idem })
  assert.equal(r1.status, 201)
  // 応答喪失を模擬してブラウザがPOSTせずGETで照合する経路
  const st = await getPreviewStatus(app, pv.previewId)
  assert.equal(st.consumedRunId, r1.runId)

  const blindRetry = await confirmPreview(app, { previewId: pv.previewId, actorId: fx.base.actorId, presentedDigest: pv.previewDigest, consentAccepted: true })
  assert.equal(blindRetry.status, 409)
  assert.equal(blindRetry.code, 'ALREADY_CONSUMED')

  const idemRetry = await confirmPreview(app, { previewId: pv.previewId, actorId: fx.base.actorId, presentedDigest: pv.previewDigest, consentAccepted: true, idempotencyKey: idem })
  assert.equal(idemRetry.status, 200)
  assert.equal(idemRetry.runId, r1.runId)
  assert.equal(idemRetry.idempotentReplay, true)
  assert.equal(await countRunsForPreview(pv.previewId), 1)
  assert.equal(await countJobsForRun(r1.runId), 1)

  // 別Previewへ同じIdempotency-Keyを流用した場合は拒否
  const pv2 = await fx.mkPreview()
  const keyConflict = await confirmPreview(app, { previewId: pv2.previewId, actorId: fx.base.actorId, presentedDigest: pv2.previewDigest, consentAccepted: true, idempotencyKey: idem })
  assert.equal(keyConflict.status, 409)
  assert.equal(keyConflict.code, 'IDEMPOTENCY_KEY_CONFLICT')
  assert.equal(await countRunsForPreview(pv2.previewId), 0)
  return { firstStatus: r1.status, getLookupRunMatches: true, blindRetryStatus: blindRetry.status, idempotentRetryReturnedSameRun: true, keyReuseOnOtherPreviewStatus: keyConflict.status }
} })

cases.push({ name: 'Confirm rollback原子性：Consent消費直前のDB障害でRun・Graphile Job・予算予約・台帳が全てROLLBACKされる（同一Tx参加の実証）', run: async () => {
  const fx = await makeFixture('s4_rollback')
  const pv = await fx.mkPreview()
  const jobsBefore = (await admin.query(`select count(*)::int as c from graphile_worker.jobs`)).rows[0].c
  const runsBefore = (await admin.query(`select count(*)::int as c from siso.runs`)).rows[0].c
  const resBefore = (await admin.query(`select count(*)::int as c from c2_poc.budget_reservations`)).rows[0].c
  const ledgerBefore = (await admin.query(`select count(*)::int as c from c2_poc.budget_ledger`)).rows[0].c

  // 消費UPDATEのタイミング（予約・Run・Job作成後）で例外を起こすPoC専用の一時トリガー
  await admin.query(`
    create or replace function c2_poc.inject_fault_for_preview() returns trigger language plpgsql as $$
    begin
      if old.id = TG_ARGV[0]::uuid then raise exception 'injected_fault_at_consume_after_run_job_budget'; end if;
      return new;
    end $$;
    create trigger c2_test_fault BEFORE UPDATE ON c2_poc.previews for each row execute function c2_poc.inject_fault_for_preview('${pv.previewId}');
  `)
  let caught = null
  try {
    await confirmPreview(app, { previewId: pv.previewId, actorId: fx.base.actorId, presentedDigest: pv.previewDigest, consentAccepted: true })
  } catch (e) {
    caught = e.message
  } finally {
    await admin.query(`drop trigger if exists c2_test_fault on c2_poc.previews`)
  }
  assert.match(caught || '', /injected_fault_at_consume_after_run_job_budget/)

  const jobsAfter = (await admin.query(`select count(*)::int as c from graphile_worker.jobs`)).rows[0].c
  const runsAfter = (await admin.query(`select count(*)::int as c from siso.runs`)).rows[0].c
  const resAfter = (await admin.query(`select count(*)::int as c from c2_poc.budget_reservations`)).rows[0].c
  const ledgerAfter = (await admin.query(`select count(*)::int as c from c2_poc.budget_ledger`)).rows[0].c
  const st = await getPreviewStatus(app, pv.previewId)
  assert.equal(st.consumed, false)
  assert.equal(jobsAfter, jobsBefore, 'Graphile Jobがrollbackされていない！')
  assert.equal(runsAfter, runsBefore, 'Runがrollbackされていない！')
  assert.equal(resAfter, resBefore, '予約行がrollbackされていない！')
  assert.equal(ledgerAfter, ledgerBefore, '予約台帳がrollbackされていない！')
  return { faultAfterStepsReached: caught, consumedAfterRollback: false, jobsDelta: jobsAfter - jobsBefore, runsDelta: runsAfter - runsBefore, reservationsDelta: resAfter - resBefore, ledgerDelta: ledgerAfter - ledgerBefore, graphileJobParticipatesInSameTx: true }
} })

cases.push({ name: 'Pre-Run拒否（AUTHZ・Rights禁止）：偽Runを作らずc2_poc.decisionsに理由付きで記録し、stub受信0', run: async () => {
  const stubBefore = (await stubControl('/__control/stats')).total
  // memberロールはcanRequestOcr false -> Preview拒否
  const fxMember = await makeFixture('s4_member', { role: 'member', visibility: 'member' })
  const r1 = await fxMember.mkPreview()
  assert.equal(r1.status, 403)
  assert.ok(r1.decisionId)
  // Rights prohibit -> Preview拒否
  const fxDeny = await makeFixture('s4_rightsdeny', { rightsProhibit: true })
  const r2 = await fxDeny.mkPreview()
  assert.equal(r2.status, 403)
  assert.ok(r2.decisionId)
  const d1 = (await admin.query(`select run_id, allowed, reason_codes from c2_poc.decisions where id=$1`, [r1.decisionId])).rows[0]
  const d2 = (await admin.query(`select run_id, allowed, reason_codes from c2_poc.decisions where id=$1`, [r2.decisionId])).rows[0]
  assert.equal(d1.run_id, null)
  assert.equal(d1.allowed, false)
  assert.ok(JSON.stringify(d1.reason_codes).includes('AUTHZ_DENIED'))
  assert.equal(d2.run_id, null)
  assert.equal(d2.allowed, false)
  assert.ok(JSON.stringify(d2.reason_codes).length > 2)
  assert.equal((await stubControl('/__control/stats')).total, stubBefore)
  return { authzDecisionRow: d1, rightsDecisionRow: d2, fakeRunsCreated: 0, stubDelta: 0 }
} })

const suite = await runNamedTests('S4', cases)
const pass = suite.status === 'pass'
await pools.admin.end()
await pools.app.end()

await saveEvidence('S4', {
  gitHead: s3.gitHead,
  stagePoC: 'PoC-C',
  fixtureIds: ['synthetic:multiple per-case isolated fixtures (lineage source:oRiginal:alto hashed in DB)'],
  commands: ['docker compose exec -T worker node --experimental-strip-types .../stages/s4.mjs'],
  expectations: {
    tenMutationsRejected: true,
    previewTtlMs: 900000,
    parallelConfirmExactlyOne: true,
    previewImmutableColumnsProtectedByDbPrivilegeAndTrigger: true,
    atomicRollbackOfConsentRunJobReservation: true,
  },
  dbAndTransactionEvidence: suite.results.find((r) => r.name.startsWith('Confirm rollback原子性'))?.detail,
  parallelEvidence: suite.results.find((r) => r.name.startsWith('N並行Confirm'))?.detail,
  stubReceivedDeltaAcrossS4ConfirmTests: '全ケースでConfirmはHTTP送信を伴わずstub増分0（許可ケースの送信はS6/S8 Workerで検証）',
  suite,
  notes: [
    'Graphile Workerの add_job (c2_poc.register_transfer_job) が同一PostgreSQLトランザクション内で実行され、後段のConsent消費失敗時にジョブ行ごとROLLBACKされることを実測で確認した',
    'Previewの正本は c2_poc.previews であり runs.result は逆参照バックポインタのみに限定した（runs.result変更後もPreview digestは不変）',
    '直接UPDATE消費列の列GRANTはSQLインジェクション時の自己同意リスクが残るため、S9ではSECURITY DEFINERのconsume関数のみEXECUTEさせる案を推奨する',
  ],
  verdict: pass ? 'pass' : 'fail',
  proceedToNextStage: pass,
})
console.log(JSON.stringify({ stage: 'S4', status: pass ? 'pass' : 'fail', passed: suite.passed, failed: suite.failed, failures: suite.results.filter((r) => r.status === 'fail') }, null, 2))
process.exit(pass ? 0 : 1)
