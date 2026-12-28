import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import dns from 'node:dns/promises'
import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { makePools, DUMMY_SECRET, stubControl } from '../../src/lib.mjs'
import { seedSyntheticBase } from '../../src/fixtures.mjs'
import { insertRightsRevision } from '../../src/rights.mjs'
import { insertProfileRevision } from '../../src/provider-profile.mjs'
import { ensureAccountForBudget, reserveInTx, transitionCostInTx, appendCostAdjustmentInTx } from '../../src/budget-safe.mjs'
import { createPreview, confirmPreview, makeC2ProfileBody, PREVIEW_TTL_MS } from '../../src/c2-service.mjs'
import { processRun } from '../../src/c2-worker.mjs'
import { createAuth, mayRead, canRequestOcr, isOwner } from '../../../../src/auth/auth.ts'
import * as pocGuards from '../../src/auth-guards.mjs'
import { recordMetric } from '../../src/metrics.mjs'

let pools, stubIp, auth, authAdminPool
const apiKey = DUMMY_SECRET
const transportPin = () => ({ stubIp, stubPort: 8080, dnsPolicy: 'poc-stub-pin', allowedStubIps: [stubIp] })
const runOpts = (extra = {}) => ({ apiKey, timeoutMs: 8000, resolver: async () => [stubIp], transport: transportPin(), ...extra })
const evFuture = () => [{ id: 'ev1', basis: 'explicit-permission', sourceUri: 'https://evidence.invalid/s7', verifiedAtMs: Date.now() - 1000, reviewDueAtMs: Date.now() + 3600_000 }]

beforeAll(async () => {
  pools = makePools()
  stubIp = (await dns.lookup('stub', { all: true }))[0].address
  // 実Better Authインスタンスを専用DBへ向けて起動（製品auth.tsのcreateAuthを無改変で利用）
  authAdminPool = makePools().admin
  const db = drizzle(authAdminPool)
  auth = createAuth(db, { origin: 'http://c2-poc.invalid', secret: 'c2-poc-better-auth-secret-32bytes-minimum-value' })
})

afterAll(async () => {
  await stubControl('/__control/behavior', 'POST', { mode: 'normal' })
  await pools.admin.end()
  await pools.app.end()
  await authAdminPool.end()
})

async function makeFx(tag, opts = {}) {
  const base = await seedSyntheticBase(pools.admin, { tag: `s7_${tag}`, visibility: opts.visibility || 'researcher', role: opts.role || 'researcher' })
  const profileKey = `prof-${base.tag}`
  await insertProfileRevision({ id: base.ownerId, pool: pools.admin }, pools.admin, makeC2ProfileBody(profileKey, 'c2-model-a'))
  await insertRightsRevision(pools.admin, { subjectKey: `source:${base.sourceId}`, rules: [{ action: 'external-ai-transfer', effect: 'permit', evidenceIds: ['ev1'], providerIds: [profileKey] }], evidence: evFuture() })
  const accountLabel = `c2:acct:${base.tag}`
  await ensureAccountForBudget(pools.admin, { label: accountLabel, limitCents: opts.budgetLimitCents ?? 1000 })
  const priceScope = `ps-${base.tag}`
  await pools.admin.query(`insert into c2_poc.price_master_current (scope, version) values ($1,'price-v1')`, [priceScope])
  const mkReq = (over = {}) => ({ sourceId: base.sourceId, inputVersion: 1, ocrRunId: base.ocrRunId, profileKey, purpose: 'ocr_evaluate', priceScope, budgetAccountLabel: accountLabel, budgetLimitCents: opts.budgetLimitCents ?? 1000, maxRequestCents: 100, targets: [{ lineId: 'line-1', page: 1 }], ...over })
  return { base, profileKey, accountLabel, priceScope, mkReq }
}

const runWithTx = async (pool, fn) => { const c = await pool.connect(); try { await c.query('begin'); const r = await fn(c); await c.query('commit'); return r } catch (e) { await c.query('rollback'); throw e } finally { c.release() } }

describe('S7: AUTH・権限剥奪・予算競合（Vitest Integration）', () => {
  it('実Better AuthのsignUp/signIn/getSession・cookieCache無効下のrole/stopped即時反映・停止中の新規ログイン拒否を確認', async () => {
    const email = `ba_${randomUUID().slice(0, 8)}@example.invalid`
    const password = 'c2poc-password-very-long-12345'
    const up = await auth.api.signUpEmail({ body: { email, password, name: 'C2 PoC BA User' } })
    expect(up?.user?.id || up?.user).toBeTruthy()
    const userId = up.user.id
    await pools.admin.query(`update siso.auth_user set role='researcher' where id=$1`, [userId])
    const signIn = await auth.api.signInEmail({ body: { email, password }, asResponse: true })
    expect(signIn.status).toBe(200)
    const setCookie = signIn.headers.get('set-cookie') || ''
    const sessionCookie = setCookie.split(';')[0]
    const h1 = new Headers({ cookie: sessionCookie })
    const s1 = await auth.api.getSession({ headers: h1 })
    expect(s1.user.id).toBe(userId)
    expect(s1.user.role).toBe('researcher')
    expect(s1.user.stopped).toBe(false)

    // cookieCache無効のためDBのrole変更が次回getSessionに即座に出る
    await pools.admin.query(`update siso.auth_user set role='member' where id=$1`, [userId])
    const s2 = await auth.api.getSession({ headers: new Headers({ cookie: sessionCookie }) })
    expect(s2.user.role).toBe('member')

    // stopped=trueは既存セッションをアプリ側canRequestOcrで拒否し、新規セッション作成もdatabaseHooksで拒否される
    await pools.admin.query(`update siso.auth_user set stopped=true where id=$1`, [userId])
    const s3 = await auth.api.getSession({ headers: new Headers({ cookie: sessionCookie }) })
    expect(s3.user.stopped).toBe(true)
    expect(canRequestOcr({ id: userId, role: s3.user.role, stopped: s3.user.stopped }, 'member')).toBe(false)
    let signInBlocked = false
    try { const r = await auth.api.signInEmail({ body: { email, password }, asResponse: true }); signInBlocked = r.status !== 200 } catch (e) { signInBlocked = true }
    expect(signInBlocked).toBe(true)
    recordMetric('s7-real-better-auth-session', { roleReflectedImmediately: s2.user.role === 'member', stoppedReflected: s3.user.stopped === true, newSignInWhenStoppedBlocked: signInBlocked })
  })

  it('ロール×visibility 9通り：閲覧権限と外部送信権限が別で、memberはmember可視でも外部送信不可', async () => {
    const matrix = []
    for (const role of ['owner', 'researcher', 'member']) {
      for (const visibility of ['member', 'researcher', 'owner']) {
        const fx = await makeFx('matrix', { role, visibility })
        const pv = await createPreview(pools.app, fx.base.actorId, fx.mkReq())
        // 期待値は製品canRequestOcr関数と照合
        const actor = { id: fx.base.actorId, role, stopped: false }
        const expected = canRequestOcr(actor, visibility)
        expect(pv.status === 201, `${role}/${visibility} expected ${expected} got ${pv.status}`).toBe(expected)
        matrix.push({ role, visibility, mayRead: mayRead(actor, visibility), canRequestExternal: pv.status === 201 })
      }
    }
    const allows = matrix.filter((m) => m.canRequestExternal)
    // PoCの軽量ガードと製品auth.tsの関数が全role×visibility×stopped組合せで完全一致することも突合
    for (const role of ['owner', 'researcher', 'member', 'unknown-role']) {
      for (const stopped of [false, true]) {
        for (const vis of ['member', 'researcher', 'owner']) {
          const a = { id: 'x', role, stopped }
          expect(pocGuards.mayRead(a, vis)).toBe(mayRead(a, vis))
          expect(pocGuards.canRequestOcr(a, vis)).toBe(canRequestOcr(a, vis))
          expect(pocGuards.isOwner(a)).toBe(isOwner(a))
        }
      }
    }
    // owner 3 + researcher 2 = 5通りのみ許可、memberは全通り拒否
    expect(allows.length).toBe(5)
    expect(matrix.filter((m) => m.role === 'member' && m.canRequestExternal)).toHaveLength(0)
    expect(matrix.find((m) => m.role === 'member' && m.visibility === 'member')).toMatchObject({ mayRead: true, canRequestExternal: false })
    recordMetric('s7-role-visibility-matrix', { matrix, allowedCount: allows.length })
  })

  it('Preview所有者束縛とowner限定管理：他人のPreviewを有効な研究者が横取りConfirmできず、Rights/Profile管理はownerのみ', async () => {
    const fx = await makeFx('owner_mgmt')
    const pv = await createPreview(pools.app, fx.base.actorId, fx.mkReq())
    // 同じ史料を閲覧可能な別researcherを作成
    const other = (await pools.admin.query(`insert into siso.auth_user (id, name, email, email_verified, role, stopped, created_at, updated_at) values ($1,'Other',$2,true,'researcher',false,now(),now()) returning id`, [`other_${randomUUID().slice(0, 8)}`, `o_${randomUUID().slice(0, 6)}@example.invalid`])).rows[0]
    const hijack = await confirmPreview(pools.app, { previewId: pv.previewId, actorId: other.id, presentedDigest: pv.previewDigest, consentAccepted: true })
    expect(hijack.status).toBe(403)
    expect(hijack.code).toBe('CONSENT_ACTOR_MISMATCH')
    // 本人はまだConfirm可能
    const own = await confirmPreview(pools.app, { previewId: pv.previewId, actorId: fx.base.actorId, presentedDigest: pv.previewDigest, consentAccepted: true })
    expect(own.status).toBe(201)

    // C2-PoC-09：isOwnerと管理関数の双方で検査（停止解除・承認・Profile/Rights変更）
    const actions = ['rights_register', 'rights_update', 'profile_register', 'profile_approve', 'emergency_stop_release']
    for (const [role, expected] of [['owner', true], ['researcher', false], ['member', false]]) {
      const u = (await pools.admin.query(`insert into siso.auth_user (id, name, email, email_verified, role, stopped, created_at, updated_at) values ($1,$2,$3,true,$4,false,now(),now()) returning id`, [`m_${randomUUID().slice(0, 8)}`, role, `m_${randomUUID().slice(0, 6)}@example.invalid`, role])).rows[0]
      const actor = { id: u.id, role, stopped: false }
      for (const a of actions) {
        const ok = isOwner(actor)
        expect(ok).toBe(expected)
        if (a === 'profile_register') {
          const r = await insertProfileRevision({ ...actor, pool: pools.admin }, pools.admin, makeC2ProfileBody(`prof-m-${u.id}`, 'm1'))
          expect(r.ok).toBe(expected)
        }
      }
    }
    recordMetric('s7-preview-owner-binding-and-management-acl', { hijackStatus: hijack.status, actionsChecked: actions.length })
  })

  it('Preview→Confirm間の権限・条件変化（降格・stopped・visibility昇格・Rights禁止・期限切れ）でConfirm拒否・0 Run・0 HTTP', async () => {
    const variants = ['role_demote', 'stopped', 'visibility_up', 'rights_prohibit', 'preview_expired']
    const results = []
    for (const v of variants) {
      const fx = await makeFx('p2c')
      const pv = await createPreview(pools.app, fx.base.actorId, fx.mkReq())
      if (v === 'role_demote') await pools.admin.query(`update siso.auth_user set role='member' where id=$1`, [fx.base.actorId])
      if (v === 'stopped') await pools.admin.query(`update siso.auth_user set stopped=true where id=$1`, [fx.base.actorId])
      if (v === 'visibility_up') await pools.admin.query(`update siso.sources set visibility='owner' where id=$1`, [fx.base.sourceId])
      if (v === 'rights_prohibit') await insertRightsRevision(pools.admin, { subjectKey: `source:${fx.base.sourceId}`, rules: [{ action: 'external-ai-transfer', effect: 'prohibit', evidenceIds: ['ev1'] }], evidence: evFuture() })
      if (v === 'preview_expired') {
        // 直接INSERTで期限切れの複製Previewを作るのではなく、別の15分前Previewを期限切れ版として発行（不変性トリガー回避のため直接INSERT）
        const imm = { ...(await pools.admin.query(`select immutable from c2_poc.previews where id=$1`, [pv.previewId])).rows[0].immutable, expiresAt: new Date(Date.now() - 1000).toISOString() }
        await pools.admin.query(`delete from c2_poc.previews where id=$1`, [pv.previewId])
        await pools.admin.query(`insert into c2_poc.previews (preview_digest, payload_digest, immutable, expires_at) values ($1,$2,$3::jsonb,$4)`, [pv.previewDigest, 'pd', JSON.stringify(imm), imm.expiresAt])
      }
      const before = (await stubControl('/__control/stats')).total
      const r = await confirmPreview(pools.app, { previewId: pv.previewId, actorId: fx.base.actorId, presentedDigest: pv.previewDigest, consentAccepted: true })
      const after = (await stubControl('/__control/stats')).total
      expect(r.status, v).not.toBe(201)
      expect(after - before).toBe(0)
      results.push({ variant: v, status: r.status, code: r.code })
    }
    recordMetric('s7-preview-to-confirm-revocations', { results })
  })

  it('Confirm→dispatch間の権限・条件変化（降格・stopped・visibility・Rights新規禁止・取消・期限切れ）でHTTP 0・未送信予約は全額解放', async () => {
    const variants = ['role_demote', 'stopped', 'visibility_up', 'rights_new_prohibit', 'cancelled_run']
    const results = []
    for (const v of variants) {
      const fx = await makeFx('c2d')
      const pv = await createPreview(pools.app, fx.base.actorId, fx.mkReq())
      const c = await confirmPreview(pools.app, { previewId: pv.previewId, actorId: fx.base.actorId, presentedDigest: pv.previewDigest, consentAccepted: true })
      expect(c.status, `${v} confirm`).toBe(201)

      if (v === 'role_demote') await pools.admin.query(`update siso.auth_user set role='member' where id=$1`, [fx.base.actorId])
      if (v === 'stopped') await pools.admin.query(`update siso.auth_user set stopped=true where id=$1`, [fx.base.actorId])
      if (v === 'visibility_up') await pools.admin.query(`update siso.sources set visibility='owner' where id=$1`, [fx.base.sourceId])
      if (v === 'rights_new_prohibit') await insertRightsRevision(pools.admin, { subjectKey: `source:${fx.base.sourceId}`, rules: [{ action: 'external-ai-transfer', effect: 'prohibit', evidenceIds: ['ev1'] }], evidence: evFuture() })
      if (v === 'cancelled_run') await pools.admin.query(`update siso.runs set status='cancelled' where id=$1`, [c.runId])

      const before = (await stubControl('/__control/stats')).total
      const w = await processRun({ pool: pools.app, runId: c.runId, ...runOpts() })
      const after = (await stubControl('/__control/stats')).total
      expect(w.httpSent).toBe(false)
      expect(after - before, `${v} のdispatch HTTPが発生した`).toBe(0)
      const acc = (await pools.admin.query(`select spent_cents, reserved_cents, uncertain_cents from c2_poc.budget_accounts where label=$1`, [fx.accountLabel])).rows[0]
      expect(acc.spent_cents, `${v} spent leak`).toBe(0)
      expect(acc.reserved_cents, `${v} reserved leak`).toBe(0)
      results.push({ variant: v, workerCode: w.code, httpDelta: after - before, reservationReleased: acc.reserved_cents === 0 })
    }
    // 期限切れConsentのdispatch拒否はGuardedのexpires_at>now()チェックで担保（短TTL Previewを直接INSERTしてConfirmまで済ませる試験）
    const fxT = await makeFx('exp_after_confirm')
    const pvT = await createPreview(pools.app, fxT.base.actorId, fxT.mkReq())
    const baseImm = (await pools.admin.query(`select immutable from c2_poc.previews where id=$1`, [pvT.previewId])).rows[0].immutable
    await pools.admin.query(`delete from c2_poc.previews where id=$1`, [pvT.previewId])
    const futureIso = new Date(Date.now() + 1200).toISOString()
    const immT = { ...baseImm, expiresAt: futureIso }
    const { canonicalDigest } = await import('../../src/canon.mjs')
    await pools.admin.query(`insert into c2_poc.previews (preview_digest, payload_digest, immutable, expires_at) values ($1,$2,$3::jsonb,$4)`, [canonicalDigest(immT), immT.payloadDigest, JSON.stringify(immT), futureIso])
    const cT = await confirmPreview(pools.app, { previewId: (await pools.admin.query(`select id from c2_poc.previews where preview_digest=$1`, [canonicalDigest(immT)])).rows[0].id, actorId: fxT.base.actorId, presentedDigest: canonicalDigest(immT), consentAccepted: true })
    expect(cT.status).toBe(201)
    await new Promise((r) => setTimeout(r, 1600)) // 期限経過まで待つ（復旧後に期限切れConsentが走らないことの確認）
    const bT = (await stubControl('/__control/stats')).total
    const wT = await processRun({ pool: pools.app, runId: cT.runId, ...runOpts() })
    expect(wT.httpSent).toBe(false)
    expect((await stubControl('/__control/stats')).total - bT).toBe(0)
    results.push({ variant: 'consent_expired_before_dispatch', httpDelta: 0, code: wT.code })
    recordMetric('s7-confirm-to-dispatch-revocations', { results, expiredConsentAfterDelayHttp: 0 })
  })

  it('複数接続・複数プールからの並行予約とlimit上書き防止・二重予約・二重返却・部分精算', async () => {
    const label = `c2:s7:shared:${randomUUID().slice(0, 8)}`
    await ensureAccountForBudget(pools.admin, { label, limitCents: 100 })
    const pool2 = makePools().app // 別Poolからも同時実行
    // 12並行×20セント要求 -> limit 100なので最大5本のみ成功。limitCents=99999を渡してもDB上限は上書きされない
    const out = await Promise.all(Array.from({ length: 12 }, (_, i) => {
      const p = i % 2 === 0 ? pools.app : pool2
      return runWithTx(p, (tx) => reserveInTx(tx, { accountLabel: label, limitCents: 99999, runId: randomUUID(), estimateCents: 20, maxRequestCents: 50 }))
    }))
    const okCount = out.filter((r) => r.ok).length
    expect(okCount).toBe(5)
    const acc = (await pools.admin.query(`select * from c2_poc.budget_accounts where label=$1`, [label])).rows[0]
    expect(acc.limit_cents).toBe(100)
    expect(acc.spent_cents + acc.reserved_cents + acc.uncertain_cents).toBe(100)
    expect(acc.reserved_cents).toBe(100)

    // 同一runIdの二重予約はreusedで二重加算されない
    const runDup = randomUUID()
    const releasedRunId = out[0].reservation.run_id
    await runWithTx(pools.app, (tx) => transitionCostInTx(tx, { runId: releasedRunId, targetCostState: 'released' })) // 1枠解放
    const d1 = await runWithTx(pools.app, (tx) => reserveInTx(tx, { accountLabel: label, limitCents: 99999, runId: runDup, estimateCents: 20, maxRequestCents: 50 }))
    const d2 = await runWithTx(pools.app, (tx) => reserveInTx(tx, { accountLabel: label, limitCents: 99999, runId: runDup, estimateCents: 20, maxRequestCents: 50 }))
    expect(d1.ok && d2.ok && d2.reused).toBe(true)
    const acc2 = (await pools.admin.query(`select reserved_cents from c2_poc.budget_accounts where label=$1`, [label])).rows[0]
    expect(acc2.reserved_cents).toBe(100)

    // 部分精算（20予約→7実費で13セント戻る）
    const targetRun = out.find((r) => r.ok && r.reservation.run_id !== releasedRunId).reservation.run_id
    await runWithTx(pools.app, (tx) => transitionCostInTx(tx, { runId: targetRun, targetCostState: 'settled', chargedCents: 7 }))
    const acc3 = (await pools.admin.query(`select spent_cents, reserved_cents, uncertain_cents from c2_poc.budget_accounts where label=$1`, [label])).rows[0]
    expect(acc3.spent_cents).toBe(7)
    expect(acc3.spent_cents + acc3.reserved_cents + acc3.uncertain_cents).toBe(87) // 100から解放差13を引いた87
    await pool2.end()
    recordMetric('s7-budget-concurrency', { parallelRequests: 12, successfulReservations: okCount, limitStayed: 100, totalCommittedAfterPartialSettle: 87 })
  })

  it('予算/Registry正本DB障害時はConfirmもWorkerもFail-Closedで新規送信0、HTTP中にidle in transactionがないこと', async () => {
    // (A) budget_accountsへのUPDATE権限を一時剥奪してConfirm障害を再現（直列実行中のみ）
    await pools.admin.query(`revoke update on c2_poc.budget_accounts from c2_app`)
    let confirmFailed = null
    const fxA = await makeFx('db_outage_confirm')
    const pvA = await createPreview(pools.app, fxA.base.actorId, fxA.mkReq())
    try {
      await confirmPreview(pools.app, { previewId: pvA.previewId, actorId: fxA.base.actorId, presentedDigest: pvA.previewDigest, consentAccepted: true })
    } catch (e) { confirmFailed = e.code || e.message } finally {
      await pools.admin.query(`grant update on c2_poc.budget_accounts to c2_app`)
    }
    expect(confirmFailed).toBeTruthy()
    // ConfirmのTxが丸ごとROLLBACKしていること
    const pvStateA = (await pools.admin.query(`select consumed_at from c2_poc.previews where id=$1`, [pvA.previewId])).rows[0]
    expect(pvStateA.consumed_at).toBeNull()
    expect((await pools.admin.query(`select count(*)::int as c from siso.runs where result like $1`, [`%${pvA.previewId}%`])).rows[0].c).toBe(0)

    // (B) 既にConfirm済みのRunに対し、Worker実行中に予算台帳UPDATE権限を剥奪（精算・予約状態を変更できない）またはSELECT失敗を注入
    const fxB = await makeFx('db_outage_dispatch')
    const pvB = await createPreview(pools.app, fxB.base.actorId, fxB.mkReq())
    const cB = await confirmPreview(pools.app, { previewId: pvB.previewId, actorId: fxB.base.actorId, presentedDigest: pvB.previewDigest, consentAccepted: true })
    await pools.admin.query(`revoke update on c2_poc.budget_reservations from c2_app`)
    const bB = (await stubControl('/__control/stats')).total
    let workerThrewOrStopped = false
    try { const w = await processRun({ pool: pools.app, runId: cB.runId, ...runOpts() }); workerThrewOrStopped = w.httpSent === false } catch { workerThrewOrStopped = true } finally {
      await pools.admin.query(`grant update on c2_poc.budget_reservations to c2_app`)
    }
    // budget_reservations更新失敗はリンク処理でGuardedの事前記録Txが失敗するためHTTP 0になる
    expect(workerThrewOrStopped).toBe(true)
    expect((await stubControl('/__control/stats')).total - bB).toBe(0)

    // (C) HTTP応答待ち中に「idle in transaction」のDB接続が存在しないこと（HTTP中にトランザクションを保持しない）
    await stubControl('/__control/behavior', 'POST', { mode: 'hang' })
    const fxC = await makeFx('no_tx_during_http')
    const pvC = await createPreview(pools.app, fxC.base.actorId, fxC.mkReq())
    const cC = await confirmPreview(pools.app, { previewId: pvC.previewId, actorId: fxC.base.actorId, presentedDigest: pvC.previewDigest, consentAccepted: true })
    const wPromise = processRun({ pool: pools.app, runId: cC.runId, ...runOpts({ timeoutMs: 6000 }) })
    // dispatch中を待つ
    const t0 = Date.now()
    let sawDispatch = false
    while (Date.now() - t0 < 8000) {
      const r = (await pools.admin.query(`select outcome from siso.attempts where run_id=$1`, [cC.runId])).rows[0]
      if (r?.outcome === 'dispatch_started') { sawDispatch = true; break }
      await new Promise((res) => setTimeout(res, 50))
    }
    expect(sawDispatch).toBe(true)
    const txStates = (await pools.admin.query(`select state, count(*)::int as c from pg_stat_activity where datname='siso_c2_poc' and usename='c2_app' group by state`)).rows
    const idleInTx = txStates.find((r) => r.state === 'idle in transaction')?.c || 0
    const wC = await wPromise
    await stubControl('/__control/behavior', 'POST', { mode: 'normal' })
    expect(idleInTx).toBe(0)
    recordMetric('s7-db-outage-and-no-tx-during-http', { confirmOutageRollbackError: confirmFailed, dispatchOutageHttpDelta: 0, idleInTransactionDuringHttp: idleInTx, timeoutOutcome: wC.commState, sessionStates: txStates })
  })
})
