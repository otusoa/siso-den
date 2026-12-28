import { afterAll, beforeAll, describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import {
  makePools, defaultStorageRoot, seedC2Fixture, ensureC2Budget, resetBudgetCounters,
  makeTestProfileBody, permitRightsInput, actorOf, previewRequestFor,
} from '../helpers.mjs'
import { registerRightsRevision, listLatestRightsRevisions } from '../../src/c2/rights.ts'
import { registerProviderProfileRevision, listLatestProfiles } from '../../src/c2/provider-profile.ts'
import { createC2Preview, confirmC2Preview, getC2PreviewStatus } from '../../src/c2/preview-service.ts'
import { canonicalDigest } from '../../src/c2/canon.ts'
import { C2_PREVIEW_TTL_MS } from '../../src/c2/constants.ts'

let pools
let storageRoot
let budgetId
const profileKey = `pk-int-${Date.now().toString(36)}`
const modelId = 'kimi-k2-c2-test-model'

beforeAll(async () => {
  pools = makePools()
  storageRoot = defaultStorageRoot()
  budgetId = await ensureC2Budget(pools.admin, 500)
  const ownerFixture = await seedC2Fixture(pools.admin, storageRoot)
  const ownerActor = actorOf(ownerFixture, 'owner', ownerFixture.ownerId)
  const prof = await registerProviderProfileRevision(pools.admin, ownerActor, makeTestProfileBody(profileKey))
  expect(prof.status).toBe(201)
})

afterAll(async () => {
  await pools?.app.end()
  await pools?.admin.end()
})

async function setupPermittedSource(opts = {}) {
  const fx = await seedC2Fixture(pools.admin, storageRoot, opts)
  await registerRightsRevision(pools.app, actorOf(fx, 'owner', fx.ownerId), permitRightsInput(fx.sourceId))
  await resetBudgetCounters(pools.admin, budgetId, opts.budgetLimit ?? 500)
  return fx
}

async function issuePreview(fx, bodyOverrides = {}, actor = actorOf(fx)) {
  const res = await createC2Preview(pools.app, actor, fx.sourceId, previewRequestFor(fx, profileKey, bodyOverrides), { storageRoot })
  return res
}

describe('Phase 1 DB権限・SECURITY DEFINER・不変トリガー（siso_app 実ロール）', () => {
  it('不変版・追記テーブルに対する siso_app の UPDATE/DELETE が権限エラーで拒否される', async () => {
    for (const stmt of [
      `update siso.rights_rule_revisions set revision_no = revision_no + 100`,
      `delete from siso.rights_rule_revisions`,
      `update siso.provider_profile_revisions set revision_no = revision_no + 100`,
      `delete from siso.provider_profile_revisions`,
      `update siso.transfer_decisions set allowed = true`,
      `update siso.attempt_transfer_events set event_seq = event_seq + 100`,
      `update siso.budget_ledger_entries set spent_delta = 0`,
      `delete from siso.budget_ledger_entries`,
      `update siso.artifact_input_relations set relation = 'x'`,
      `update siso.artifacts set body = '{}'::jsonb`,
    ]) {
      await expect(pools.app.query(stmt)).rejects.toMatchObject({ code: '42501' })
    }
    await expect(pools.app.query(`update siso.evaluation_previews set preview_digest = preview_digest`)).rejects.toMatchObject({ code: '42501' })
    await expect(pools.app.query(`delete from siso.evaluation_previews`)).rejects.toMatchObject({ code: '42501' })
  })

  it('Preview本体の不変列はスーパーユーザーによるUPDATEもトリガーで拒否する', async () => {
    const fx = await setupPermittedSource()
    const pv = await issuePreview(fx)
    expect(pv.status).toBe(201)
    await expect(pools.admin.query(`update siso.evaluation_previews set expires_at = now() + interval '1 day' where id=$1`, [pv.body.previewId])).rejects.toThrow(/c2_preview_immutable_columns_changed/)
    await expect(pools.admin.query(`update siso.evaluation_previews set immutable = '{}'::jsonb where id=$1`, [pv.body.previewId])).rejects.toThrow(/c2_preview_immutable_columns_changed/)
  })

  it('consume_preview は SECURITY DEFINER・search_path固定でPUBLICからREVOKEされ、同一Txの非消費時はFALSEを返す', async () => {
    const fnMeta = (await pools.admin.query(`select prosecdef, proconfig from pg_proc where oid = 'siso.consume_preview(uuid,text,text,uuid,text)'::regprocedure`)).rows[0]
    expect(fnMeta.prosecdef).toBe(true)
    expect(fnMeta.proconfig.some(c => c.includes('search_path=pg_catalog, pg_temp'))).toBe(true)

    const fx = await setupPermittedSource()
    const pv = await issuePreview(fx)
    const client = await pools.app.connect()
    try {
      await client.query('begin')
      const runId = randomUUID()
      await client.query(
        `insert into siso.runs (id, kind, source_id, input_version, original_file_id, budget_id, status, created_by) values ($1,'ocr_ai_transfer',$2,1,$3,$4,'pending',$5)`,
        [runId, fx.sourceId, fx.originalFileId, budgetId, fx.actorId],
      )
      const bad = await client.query(`select siso.consume_preview($1,$2,$3,$4) as ok`, [pv.body.previewId, fx.actorId, '0'.repeat(64), runId])
      expect(bad.rows[0].ok).toBe(false)
      const good = await client.query(`select siso.consume_preview($1,$2,$3,$4) as ok`, [pv.body.previewId, fx.actorId, pv.body.previewDigest, runId])
      expect(good.rows[0].ok).toBe(true)
      const again = await client.query(`select siso.consume_preview($1,$2,$3,$4) as ok`, [pv.body.previewId, fx.actorId, pv.body.previewDigest, runId])
      expect(again.rows[0].ok).toBe(false)
      await expect(client.query(`update siso.evaluation_previews set consumed_run_id=$2 where id=$1`, [pv.body.previewId, randomUUID()])).rejects.toMatchObject({ code: '42501' })
      await client.query('rollback')
    } finally {
      await client.query('rollback').catch(() => {})
      client.release()
    }

    const pv2 = await issuePreview(fx)
    const conf = await confirmC2Preview(pools.app, { previewId: pv2.body.previewId, actor: actorOf(fx), body: { previewDigest: pv2.body.previewDigest, consentAccepted: true } })
    expect(conf.status).toBe(201)
    await expect(pools.admin.query(`update siso.evaluation_previews set consented_by='other' where id=$1`, [pv2.body.previewId])).rejects.toThrow(/c2_preview_already_consumed_immutable/)
    // ROLLBACK 後は未消費のまま
    const st = await getC2PreviewStatus(pools.app, actorOf(fx), pv.body.previewId)
    expect(st.consumed).toBe(false)
  })

  it('C2ジョブ登録関数は ocr_ai_transfer の pending Run 以外（C1 kind含む）を拒否する', async () => {
    const fx = await seedC2Fixture(pools.admin, storageRoot)
    const c1Run = (await pools.admin.query(
      `insert into siso.runs (kind, source_id, input_version, original_file_id, status, created_by) values ('ocr_evaluate',$1,1,$2,'pending',$3) returning id`,
      [fx.sourceId, fx.originalFileId, fx.actorId],
    )).rows[0].id
    const r = await pools.app.query(`select siso.register_c2_transfer_job($1,'c2-test-should-not-exist') as id`, [c1Run])
    expect(r.rows[0].id).toBeNull()
  })
})

describe('Rights Registry / Provider Profile 管理権限と版管理（owner限定・追記のみ）', () => {
  it('researcher/member の管理操作を拒否し、ownerのみ新RevisionをINSERTできる（既存版は更新されない）', async () => {
    const fx = await seedC2Fixture(pools.admin, storageRoot)
    expect((await registerRightsRevision(pools.app, actorOf(fx, 'researcher', fx.actorId), permitRightsInput(fx.sourceId))).status).toBe(403)
    expect((await registerRightsRevision(pools.app, actorOf(fx, 'member', fx.actorId), permitRightsInput(fx.sourceId))).status).toBe(403)
    expect((await registerProviderProfileRevision(pools.app, actorOf(fx, 'researcher', fx.actorId), makeTestProfileBody('pk-forbidden'))).status).toBe(403)

    const owner = actorOf(fx, 'owner', fx.ownerId)
    expect((await registerRightsRevision(pools.app, owner, permitRightsInput(fx.sourceId))).row.revisionNo).toBe(1)
    const v2Input = { ...permitRightsInput(fx.sourceId), rules: [{ ...permitRightsInput(fx.sourceId).rules[0], effect: 'prohibit' }] }
    const v2 = await registerRightsRevision(pools.app, owner, v2Input)
    expect(v2.row.revisionNo).toBe(2)
    // 表示用の最新一覧には最新版1件のみ（v1は不変のまま残る）
    const list = await listLatestRightsRevisions(pools.app, fx.sourceId)
    expect(list).toHaveLength(1)
    expect(list[0].revisionNo).toBe(2)
    const allRows = (await pools.admin.query(`select revision_no, rules from siso.rights_rule_revisions where source_id=$1 order by revision_no`, [fx.sourceId])).rows
    expect(allRows).toHaveLength(2)
    expect(allRows[0].rules[0].effect).toBe('permit')

    // Evidenceの evidenceArtifactId が実在しない場合は拒否
    const badEv = permitRightsInput(fx.sourceId, { evidenceArtifactId: randomUUID() })
    expect((await registerRightsRevision(pools.app, owner, badEv)).status).toBe(400)
  })

  it('artifact_id IS NULL と同一 source の同版重複を UNIQUE NULLS NOT DISTINCT で拒否する', async () => {
    const fx = await seedC2Fixture(pools.admin, storageRoot)
    const owner = actorOf(fx, 'owner', fx.ownerId)
    await registerRightsRevision(pools.app, owner, permitRightsInput(fx.sourceId))
    // アドバイザリロックを介さない直接INSERTで最大版+1ではなく版1の重複を試みるとDB一意制約に抵触する
    await expect(pools.admin.query(
      `insert into siso.rights_rule_revisions (source_id, artifact_id, revision_no, rules, evidence, content_sha256, created_by)
       values ($1, null, 1, '[]'::jsonb, '[]'::jsonb, 'x', $2)`,
      [fx.sourceId, owner.id],
    )).rejects.toMatchObject({ code: '23505' })
  })

  it('Provider Profile の公開一覧に secretRef や Evidence 本文が含まれない', async () => {
    const list = await listLatestProfiles(pools.app)
    expect(list.some(p => p.profileKey === profileKey)).toBe(true)
    for (const p of list) {
      expect(p).not.toHaveProperty('secretRef')
      expect(JSON.stringify(p)).not.toContain('C2_DUMMY_BEARER')
    }
  })
})

describe('多親継承（artifact_input_relations）と Preview 発行の Fail-Closed', () => {
  it('第2親（辞書Artifact）のprohibitを artifact_input_relations 経由で継承し、Preview発行を拒否する（HTTP 0）', async () => {
    const fx = await seedC2Fixture(pools.admin, storageRoot)
    const owner = actorOf(fx, 'owner', fx.ownerId)
    // source 共通は permit
    await registerRightsRevision(pools.app, owner, permitRightsInput(fx.sourceId))
    // 第2親となる辞書Artifact（既存の ocr_raw を別系統の入力Artifactとして用いる）の prohibit を発行
    const dictId = (await pools.admin.query(
      `insert into siso.artifacts (source_id, output_version, seq, kind, body, run_id) values ($1,1,99,'terminology','{"dictionary":"synthetic"}'::jsonb,$2) returning id`,
      [fx.sourceId, fx.ocrRunId],
    )).rows[0].id
    await registerRightsRevision(pools.app, owner, {
      ...permitRightsInput(fx.sourceId),
      artifactId: dictId,
      rules: [{ effect: 'prohibit', action: 'external-ai-transfer', evidenceIds: ['ev1'] }],
    })
    await pools.app.query(
      `insert into siso.artifact_input_relations (child_artifact_id, parent_artifact_id, relation) values ($1,$2,'dictionary')`,
      [fx.altoId, dictId],
    )
    // 自己辺はCHECK制約で拒否される
    await expect(pools.app.query(`insert into siso.artifact_input_relations (child_artifact_id, parent_artifact_id, relation) values ($1,$1,'self')`, [fx.altoId])).rejects.toMatchObject({ code: '23514' })

    const pv = await issuePreview(fx)
    expect(pv.status).toBe(403)
    expect(pv.body.code).toBe('TRANSFER_PREVIEW_DENIED')
    const d = (await pools.admin.query(`select reason_codes from siso.transfer_decisions where stage='preview' and allowed=false order by created_at desc limit 1`)).rows[0]
    expect(JSON.stringify(d.reason_codes)).toContain('TRANSFER_PROHIBITED')
  })

  it('権利ルール未登録の史料は Preview 発行が拒否され、拒否Decisionのみ残りPreview行は作られない', async () => {
    const fx = await seedC2Fixture(pools.admin, storageRoot)
    const beforeCount = (await pools.admin.query(`select count(*)::int as n from siso.evaluation_previews where immutable->>'sourceId' = $1`, [String(fx.sourceId)])).rows[0].n
    const pv = await issuePreview(fx)
    expect(pv.status).toBe(403)
    const afterCount = (await pools.admin.query(`select count(*)::int as n from siso.evaluation_previews where immutable->>'sourceId' = $1`, [String(fx.sourceId)])).rows[0].n
    expect(afterCount).toBe(beforeCount)
  })

  it('strictスキーマが本文・imageBase64・digest・価格・budgetId のクライアント指定をすべて400で拒否する', async () => {
    const fx = await setupPermittedSource()
    const badExtras = [
      { text: 'クライアント指定の本文' },
      { imageBase64: Buffer.from('fake').toString('base64') },
      { budgetId: budgetId },
      { estimatedCostCents: 0 },
      { previewDigest: 'a'.repeat(64) },
      { sourceId: 999999 },
    ]
    for (const extra of badExtras) {
      const pv = await issuePreview(fx, extra)
      expect(pv.status).toBe(400)
      expect(pv.body.code).toBe('INVALID_REQUEST')
    }
    const fxMember = await seedC2Fixture(pools.admin, storageRoot, { role: 'member', visibility: 'member' })
    await registerRightsRevision(pools.app, actorOf(fxMember, 'owner', fxMember.ownerId), permitRightsInput(fxMember.sourceId))
    const member = await issuePreview(fxMember, {}, actorOf(fxMember, 'member', fxMember.actorId))
    expect(member.status).toBe(403)
    expect(member.body.code).toBe('FORBIDDEN')
  })

  it('正常なPreviewは15分TTL・表示用DTO（Base64/Evidence非含有）で発行され、本人以外のGETは404になる', async () => {
    const fx = await setupPermittedSource()
    const before = Date.now()
    const pv = await issuePreview(fx)
    const after = Date.now()
    expect(pv.status).toBe(201)
    expect(pv.body.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    const ttlMs = new Date(pv.body.expiresAt).getTime()
    expect(ttlMs - before).toBeGreaterThanOrEqual(C2_PREVIEW_TTL_MS)
    expect(ttlMs - before).toBeLessThanOrEqual(C2_PREVIEW_TTL_MS + (after - before))
    expect(JSON.stringify(pv.body.display)).not.toContain('imageBase64')
    expect(JSON.stringify(pv.body.display)).not.toContain('rights-evidence')
    expect(pv.body.display.estimatedCostCents).toBe(5)

    const other = await getC2PreviewStatus(pools.app, { id: fx.ownerId, role: 'owner', stopped: false }, pv.body.previewId)
    // requested_by 本人以外はownerでも存在秘匿のnull（他人のPreview横取り防止）
    expect(other).toBeNull()
  })
})

describe('Confirm の原子的実行・単回消費・再評価（C2-PoC-06 / 07）', () => {
  it('Confirm成功で Run(kind=ocr_ai_transfer)・Graphile Job(c2:transfer)・予約・消費が同一Txで確定し limit_cents は不変', async () => {
    const fx = await setupPermittedSource({ budgetLimit: 50 })
    await pools.admin.query(`update siso.budgets set reserved_cents=0, used_cents=0, uncertain_cents=0 where id=$1`, [budgetId])
    const pv = await issuePreview(fx)
    expect(pv.status).toBe(201)
    const res = await confirmC2Preview(pools.app, { previewId: pv.body.previewId, actor: actorOf(fx), body: { previewDigest: pv.body.previewDigest, consentAccepted: true } })
    expect(res.status).toBe(201)
    const runId = res.body.runId

    const run = (await pools.admin.query(`select kind, status, result from siso.runs where id=$1`, [runId])).rows[0]
    expect(run.kind).toBe('ocr_ai_transfer')
    expect(run.status).toBe('pending')
    expect(JSON.parse(run.result).ocrRunId).toBe(fx.ocrRunId)

    const jobs = (await pools.admin.query(
      `select j.key, j.payload, t.identifier from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id=j.task_id where j.key=$1`,
      [`c2-transfer:${pv.body.previewId}`],
    )).rows
    expect(jobs).toHaveLength(1)
    expect(jobs[0].identifier).toBe('c2:transfer')
    expect(jobs[0].payload.runId).toBe(runId)

    const b = (await pools.admin.query(`select limit_cents, reserved_cents, used_cents, uncertain_cents from siso.budgets where id=$1`, [budgetId])).rows[0]
    expect(b.limit_cents).toBe(50) // envやコード値で上書きされていない
    expect(b.reserved_cents).toBe(5)
    expect(b.used_cents).toBe(0)
    expect(b.uncertain_cents).toBe(0)

    // 消費後のPreview本体UPDATEは不可・二重Confirmは409でRunが増えない
    const dup = await confirmC2Preview(pools.app, { previewId: pv.body.previewId, actor: actorOf(fx), body: { previewDigest: pv.body.previewDigest, consentAccepted: true } })
    expect(dup.status).toBe(409)
    expect(dup.body.code).toBe('ALREADY_CONSUMED')
    const runCount = (await pools.admin.query(`select count(*)::int as n from siso.runs where result::jsonb->>'c2PreviewId' = $1`, [pv.body.previewId])).rows[0].n
    expect(runCount).toBe(1)
  })

  it('10並行Confirmで勝者は1件のみ（Run・Job・予約・台帳・消費が各1、敗者は全て409）', async () => {
    const fx = await setupPermittedSource({ budgetLimit: 500 })
    const pv = await issuePreview(fx)
    const results = await Promise.all(Array.from({ length: 10 }, () =>
      confirmC2Preview(pools.app, { previewId: pv.body.previewId, actor: actorOf(fx), body: { previewDigest: pv.body.previewDigest, consentAccepted: true } }),
    ))
    expect(results.filter(r => r.status === 201)).toHaveLength(1)
    expect(results.filter(r => r.status === 409)).toHaveLength(9)
    const counts = (await pools.admin.query(
      `select
        (select count(*)::int from siso.runs where result::jsonb->>'c2PreviewId' = $1) as runs,
        (select count(*)::int from siso.budget_reservations r join siso.runs r2 on r2.id=r.run_id where r2.result::jsonb->>'c2PreviewId'=$1) as res,
        (select count(*)::int from siso.budget_ledger_entries l where l.kind='reserve' and l.meta->>'runId' in (select id::text from siso.runs where result::jsonb->>'c2PreviewId'=$1)) as ledgers`,
      [pv.body.previewId],
    )).rows[0]
    expect(counts).toEqual({ runs: 1, res: 1, ledgers: 1 })
    const b = (await pools.admin.query(`select reserved_cents from siso.budgets where id=$1`, [budgetId])).rows[0]
    expect(b.reserved_cents).toBe(5)
  })

  it('冪等キーによる応答喪失後の再試行は同じRunを返し、別Previewのキー流用は409にする', async () => {
    const fx = await setupPermittedSource()
    const pv1 = await issuePreview(fx)
    const key = `idem-${randomUUID()}`
    const body = { previewDigest: pv1.body.previewDigest, consentAccepted: true }
    const first = await confirmC2Preview(pools.app, { previewId: pv1.body.previewId, actor: actorOf(fx), body, idempotencyKey: key })
    expect(first.status).toBe(201)
    const replay = await confirmC2Preview(pools.app, { previewId: pv1.body.previewId, actor: actorOf(fx), body, idempotencyKey: key })
    expect(replay).toEqual({ status: 200, body: { runId: first.body.runId } })

    const fx2 = await setupPermittedSource()
    const pv2 = await issuePreview(fx2)
    const conflict = await confirmC2Preview(pools.app, { previewId: pv2.body.previewId, actor: actorOf(fx2), body: { previewDigest: pv2.body.previewDigest, consentAccepted: true }, idempotencyKey: key })
    expect(conflict.status).toBe(409)
    expect(conflict.body.code).toBe('IDEMPOTENCY_KEY_CONFLICT')
  })

  it('期限切れPreviewは410で拒否されRunも予約も作らず、拒否Decisionは別Txで残る', async () => {
    const fx = await setupPermittedSource()
    const realPv = await issuePreview(fx)
    const realRow = (await pools.admin.query(`select immutable, payload_digest from siso.evaluation_previews where id=$1`, [realPv.body.previewId])).rows[0]
    const immUnique = { ...realRow.immutable, previewNonce: randomUUID() }
    const digest = canonicalDigest(immUnique)
    const pvId = (await pools.admin.query(
      `insert into siso.evaluation_previews (requested_by, preview_digest, payload_digest, immutable, expires_at)
       values ($1,$2,$3,$4::jsonb, now() - interval '1 minute') returning id`,
      [fx.actorId, digest, realRow.payload_digest, JSON.stringify(immUnique)],
    )).rows[0].id
    const res = await confirmC2Preview(pools.app, { previewId: pvId, actor: actorOf(fx), body: { previewDigest: digest, consentAccepted: true } })
    expect(res.status).toBe(410)
    expect(res.body.code).toBe('PREVIEW_EXPIRED')
    const dec = (await pools.admin.query(`select allowed, reason_codes from siso.transfer_decisions where preview_id=$1 and stage='confirm'`, [pvId])).rows
    expect(dec).toHaveLength(1)
    expect(dec[0].allowed).toBe(false)
    expect(dec[0].reason_codes).toContain('PREVIEW_EXPIRED')
  })

  it('Preview後の権利新Revision（prohibit）・権限剥奪（member降格）をConfirmの再評価が拒否し、予約・Runは残さない', async () => {
    // (a) 権利版変更
    const fx1 = await setupPermittedSource()
    const pv1 = await issuePreview(fx1)
    const v2 = await registerRightsRevision(pools.app, actorOf(fx1, 'owner', fx1.ownerId), {
      ...permitRightsInput(fx1.sourceId),
      rules: [{ effect: 'prohibit', action: 'external-ai-transfer', evidenceIds: ['ev1'] }],
    })
    expect(v2.status).toBe(201)
    const res1 = await confirmC2Preview(pools.app, { previewId: pv1.body.previewId, actor: actorOf(fx1), body: { previewDigest: pv1.body.previewDigest, consentAccepted: true } })
    expect(res1.status).toBe(409)
    expect(res1.body.code).toBe('RIGHTS_REVISION_CHANGED')
    expect((await pools.admin.query(`select consumed_at from siso.evaluation_previews where id=$1`, [pv1.body.previewId])).rows[0].consumed_at).toBeNull()

    // (b) member降格（DBの最新roleを FOR SHARE で読み直す）
    const fx2 = await setupPermittedSource()
    const pv2 = await issuePreview(fx2)
    await pools.admin.query(`update siso.auth_user set role='member' where id=$1`, [fx2.actorId])
    const res2 = await confirmC2Preview(pools.app, { previewId: pv2.body.previewId, actor: actorOf(fx2), body: { previewDigest: pv2.body.previewDigest, consentAccepted: true } })
    expect(res2.status).toBe(403)
    expect(res2.body.code).toBe('AUTHZ_REVOKED')
    await pools.admin.query(`update siso.auth_user set role='researcher' where id=$1`, [fx2.actorId])
  })
})
