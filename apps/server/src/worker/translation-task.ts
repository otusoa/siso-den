import type { Task } from 'graphile-worker'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { canEditRevision, type Actor } from '../auth/auth.ts'
import { getReservationForRun, linkAttemptToReservationInTx, lockBudgetAccount, reserveInTx, transitionCostInTx } from '../c2/budget-ledger.ts'
import { canonicalDigest, sha256Bytes } from '../c2/canon.ts'
import { resolveCurrentRights, ruleMatches } from '../c2/rights.ts'
import { withTx } from '../c2/tx.ts'

const model = 'local-translation-mock-v1'
const budgetLabel = 'translation:mock:budget'
const promptVersion = 'modern-ja-v1'
const instruction = '対象段落だけを標準的で中立的な現代日本語に訳す。前後は補助文脈。原意を優先し、原文にない情報を加えず、曖昧さと複数解釈を保つ。神名・教義用語・歴史的概念は必要に応じて原語を保つ。'
const mockRights = {
  purpose: 'translation', profileKey: model, finalProviderId: model, gatewayId: 'none',
  modelId: model, processingRegions: [], retentionPolicy: 'zero-retention', trainingPolicy: 'not-used',
}

export const translationRequest = z.strictObject({
  artifactId: z.uuid(),
  mode: z.enum(['adopted', 'draft']).default('adopted'),
  paragraph: z.number().int().nonnegative(),
})
type Request = z.infer<typeof translationRequest>
type Visibility = 'member' | 'researcher' | 'owner'
const pinnedSchema = translationRequest.extend({
  inputHash: z.string().regex(/^[a-f0-9]{64}$/),
  model: z.literal(model),
  promptVersion: z.literal(promptVersion),
  promptHash: z.string(),
})
type Pinned = z.infer<typeof pinnedSchema>

export function translationMockEnabled() {
  return process.env.SISO_TRANSLATION_MOCK_ENABLED === 'true'
}

export function translationParagraphs(text: string) {
  return text.split(/(?:\r?\n[\t \u3000]*){2,}/u).map(value => value.trim()).filter(Boolean)
}

async function readInput(tx: PoolClient, sourceId: number, request: Request, starting = false) {
  const row = (await tx.query<{ text: string | null; version: number | null }>(
    `select case when $3='adopted' then r.body else a.body->>'text' end as text,
            case when $3='adopted' then r.version else a.output_version end as version
       from siso.artifacts a
       left join siso.artifact_adoptions d on d.artifact_id=a.id and d.source_id=a.source_id
       left join siso.source_revisions r on r.source_id=d.source_id and r.version=d.version
      where a.source_id=$1 and a.id=$2 and a.kind='ocr_revised'
        and (not $4::boolean or $3='adopted' or d.artifact_id is null)`,
    [sourceId, request.artifactId, request.mode, starting],
  )).rows[0]
  if (!row?.text || !row.version || row.text.length > 500_000) return null
  const paragraphs = translationParagraphs(row.text)
  const { paragraph } = request
  const target = paragraphs[paragraph]
  if (!target || target.length > 8000) return null
  return {
    version: row.version, inputHash: sha256Bytes(Buffer.from(row.text, 'utf8')), target,
    before: paragraphs[paragraph - 1]?.slice(-8000) ?? null,
    after: paragraphs[paragraph + 1]?.slice(0, 8000) ?? null,
  }
}

async function canTranslate(tx: PoolClient, sourceId: number, actorId: string) {
  const source = (await tx.query<{ visibility: Visibility }>(
    'select visibility from siso.sources where id=$1 for share', [sourceId],
  )).rows[0]
  if (!source) return false
  const actor = (await tx.query<Actor>('select id, role, stopped from siso.auth_user where id=$1 for share', [actorId])).rows[0]
  return canEditRevision(actor, source.visibility)
}

async function translationRights(tx: PoolClient, sourceId: number, artifactId: string, lockRevisions = false) {
  const now = Date.now()
  const { effective, currentRevisionIds, latestRevisions, evaluatedAt } =
    await resolveCurrentRights(tx, sourceId, [artifactId], mockRights, now, lockRevisions)
  if (effective.effect !== 'permit' || effective.graphInvalid) return null
  const rows = latestRevisions.map(row => ({ ...row, rules: row.rules as Parameters<typeof ruleMatches>[0][] }))
  // モックで充足を確認できる条件だけを受け付ける。
  if (rows.some(({ rules }) => rules.some(rule => ruleMatches(rule, mockRights, evaluatedAt) === true &&
    rule.constraints?.some(condition => !['zero-data-retention', 'no-model-training'].includes((condition as { type: string }).type)),
  ))) return null
  return rows.some(({ source_id, rules }) => source_id === sourceId && rules.some(rule =>
    rule.effect === 'permit' && rule.purposes?.includes('translation')
    && rule.providerIds?.includes(model) && ruleMatches(rule, mockRights, evaluatedAt) === true,
  )) ? currentRevisionIds.sort() : null
}

export async function enqueueTranslation(pool: Pool, sourceId: number, actorId: string, request: Request) {
  return withTx(pool, async tx => {
    if (!await canTranslate(tx, sourceId, actorId)) return { error: 'FORBIDDEN', status: 403 } as const
    if (!translationMockEnabled()) return { error: 'MOCK_DISABLED', status: 503 } as const
    const input = await readInput(tx, sourceId, request, true)
    if (!input) return { error: 'INPUT_NOT_FOUND', status: 404 } as const
    if (!await translationRights(tx, sourceId, request.artifactId)) return { error: 'TRANSLATION_NOT_PERMITTED', status: 403 } as const
    const pinned: Pinned = {
      ...request, inputHash: input.inputHash, model, promptVersion, promptHash: canonicalDigest(instruction),
    }
    const { id } = (await tx.query<{ id: string }>(
      `insert into siso.runs (kind, source_id, input_version, created_by, result)
       values ('translate',$1,$2,$3,$4) returning id`,
      [sourceId, input.version, actorId, JSON.stringify(pinned)],
    )).rows[0]!
    const job = await tx.query('select siso.register_translation_job($1) as id', [id])
    if (!job.rows[0]?.id) throw new Error('translation_job_not_registered')
    return { id } as const
  })
}

const resultSchema = z.strictObject({
  translation: z.string().min(1).max(8000),
  notes: z.array(z.string()).max(20),
  uncertainties: z.array(z.string()).max(20),
  interpretationCautions: z.array(z.string()).max(20),
})
type MockInput = { target: string; before: string | null; after: string | null; instruction: string }
type Mock = (input: MockInput) => z.infer<typeof resultSchema> | null
const fixtures = new Map([
  ['朝まだき、里人は川のほとりに集ひたり。', '明け方、村の人たちは川辺に集まっていた。'],
  ['翁は、雨降らば道を改むべしと言へり。', '老人は、雨が降ったら別の道を通るべきだと言った。'],
  ['そののち、皆おのおのの家へ帰りぬ。', 'その後、皆はそれぞれの家に帰った。'],
])
const translateMock: Mock = ({ target }) => {
  const translation = fixtures.get(target)
  return translation ? { translation, notes: [], uncertainties: [], interpretationCautions: [] } : null
}

type Run = { source_id: number; input_version: number; created_by: string; status: string; result: string }
async function lockRun(tx: PoolClient, runId: string) {
  return (await tx.query<Run>(
    "select source_id,input_version,created_by,status,result from siso.runs where id=$1 and kind='translate' for update",
    [runId],
  )).rows[0]
}

async function failRun(tx: PoolClient, runId: string, reason: string, cancelled = false) {
  if ((await getReservationForRun(tx, runId))?.state === 'reserved') {
    const released = await transitionCostInTx(tx, { runId, targetCostState: 'released', reason })
    if (!released.ok) throw new Error('translation_budget_release_failed')
  }
  await tx.query("update siso.attempts set outcome=$2 where run_id=$1 and outcome='prepared'", [runId, reason])
  await tx.query('update siso.runs set status=$2, finalized_at=now() where id=$1', [runId, cancelled ? 'cancelled' : 'failed'])
}

export async function cancelTranslation(pool: Pool, runId: string) {
  return withTx(pool, async tx => {
    const run = await lockRun(tx, runId)
    if (run?.status === 'cancelled') return true
    if (run?.status !== 'pending' && run?.status !== 'running') return false
    await failRun(tx, runId, 'cancelled', true)
    return true
  })
}

export async function recoverExhaustedTranslations(pool: Pool) {
  const candidates = await pool.query<{ run_id: string }>('select run_id from siso.exhausted_translation_runs()')
  let recovered = 0
  for (const { run_id: runId } of candidates.rows) {
    const changed = await withTx(pool, async tx => {
      const run = await lockRun(tx, runId)
      if (run?.status !== 'running') return false
      const exhausted = await tx.query('select run_id from siso.exhausted_translation_runs($1)', [runId])
      if (!exhausted.rowCount) return false
      await failRun(tx, runId, 'retry_exhausted')
      return true
    })
    if (changed) recovered++
  }
  return recovered
}

async function checkInput(tx: PoolClient, run: Run) {
  if (!translationMockEnabled() || !await canTranslate(tx, run.source_id, run.created_by)) return null
  const pinned = pinnedSchema.safeParse(JSON.parse(run.result))
  if (!pinned.success || pinned.data.promptHash !== canonicalDigest(instruction)) return null
  const input = await readInput(tx, run.source_id, pinned.data)
  if (!input || input.inputHash !== pinned.data.inputHash || input.version !== run.input_version) return null
  const rights = await translationRights(tx, run.source_id, pinned.data.artifactId)
  return rights ? { pinned: pinned.data, input, rights } : null
}

export async function processTranslation(pool: Pool, runId: string, invoke: Mock = translateMock) {
  const prepared = await withTx(pool, async tx => {
    const run = await lockRun(tx, runId)
    if (!run || !['pending', 'running'].includes(run.status)) return false
    if (run.status === 'running') return true
    const checked = await checkInput(tx, run)
    if (!checked) {
      await failRun(tx, runId, 'permission_or_input_changed')
      return false
    }
    const budgetId = z.uuid().safeParse(process.env.SISO_TRANSLATION_MOCK_BUDGET_ID)
    const budget = budgetId.success ? (await tx.query<{ id: string }>(
      'select id from siso.budgets where id=$1 and label=$2', [budgetId.data, budgetLabel],
    )).rows[0] : undefined
    if (!budget || !(await reserveInTx(tx, { runId, budgetId: budget.id, estimateCents: 1, maxRequestCents: 1 })).ok) {
      await failRun(tx, runId, 'budget_denied')
      return false
    }
    const attempt = (await tx.query<{ id: string }>(
      `insert into siso.attempts (run_id,seq,provider,outcome,result)
       values ($1,1,$2,'prepared',$3) returning id`,
      [runId, model, JSON.stringify({ ...checked.pinned, rights: checked.rights })],
    )).rows[0]!
    if (!(await linkAttemptToReservationInTx(tx, { runId, attemptId: attempt.id })).ok) {
      throw new Error('translation_budget_link_failed')
    }
    await tx.query("update siso.runs set status='running', budget_id=$2 where id=$1", [runId, budget.id])
    return true
  })
  if (!prepared) return

  await withTx(pool, async tx => {
    const run = await lockRun(tx, runId)
    if (run?.status !== 'running') return
    const checked = await checkInput(tx, run)
    const attempt = (await tx.query<{ id: string; result: string }>(
      "select id,result from siso.attempts where run_id=$1 and seq=1 and outcome='prepared'", [runId],
    )).rows[0]
    const reservation = await getReservationForRun(tx, runId)
    if (!checked || !attempt || reservation?.state !== 'reserved' || reservation.attempt_id !== attempt.id
      || attempt.result !== JSON.stringify({ ...checked.pinned, rights: checked.rights })) {
      await failRun(tx, runId, 'dispatch_denied')
      return
    }
    await lockBudgetAccount(tx, reservation.budget_id)
    const budget = await tx.query(
      `select id from siso.budgets where id=$1 and label=$2
        and reserved_cents+used_cents+uncertain_cents <= limit_cents for update`,
      [reservation.budget_id, budgetLabel],
    )
    if (!budget.rowCount || reservation.budget_id !== process.env.SISO_TRANSLATION_MOCK_BUDGET_ID) {
      await failRun(tx, runId, 'budget_denied')
      return
    }
    const { input, pinned, rights } = checked
    const payload = { target: input.target, before: input.before, after: input.after, instruction }
    const contextHash = canonicalDigest({
      purpose: mockRights.purpose, model, sourceId: run.source_id, version: input.version,
      pinned, rights, payloadHash: canonicalDigest(payload),
    })
    // 確定済みの準備Attemptに判定を関連付ける。純粋なモックの最終判定と成果は同じTxで確定する。
    await tx.query('savepoint translation_dispatch')
    await tx.query(
      `insert into siso.transfer_decisions (run_id,attempt_id,stage,allowed,reason_codes,policy_version,context_sha256)
       values ($1,$2,'dispatch',true,'["ALLOWED"]'::jsonb,'translation-mock-v1',$3)`,
      [runId, attempt.id, contextHash],
    )
    const finalRights = await translationRights(tx, run.source_id, pinned.artifactId, true)
    if (!finalRights || JSON.stringify(finalRights) !== JSON.stringify(rights)) {
      await tx.query('rollback to savepoint translation_dispatch')
      await tx.query(
        `insert into siso.transfer_decisions (run_id,attempt_id,stage,allowed,reason_codes,policy_version,context_sha256)
         values ($1,$2,'dispatch',false,'["RIGHTS_CHANGED_OR_DENIED"]'::jsonb,'translation-mock-v1',$3)`,
        [runId, attempt.id, contextHash],
      )
      await failRun(tx, runId, 'dispatch_denied')
      return
    }
    // 同一プロセス内の純粋なモックだけを呼ぶ。DB確定前の停止後も副作用なしで再計算できる。
    const output = resultSchema.safeParse(invoke(payload))
    if (!output.success) {
      await failRun(tx, runId, 'mock_input_unsupported')
      return
    }
    const cost = await transitionCostInTx(tx, { runId, targetCostState: 'settled', chargedCents: 0, reason: 'local_translation_mock' })
    if (!cost.ok || cost.duplicate) throw new Error('translation_budget_settlement_failed')
    const body = {
      ...output.data, sourceText: input.target,
      reference: { sourceId: run.source_id, version: input.version, ...pinned, context: { previous: input.before !== null, next: input.after !== null } },
      provenance: { runId, attemptId: attempt.id, rightsRevisionIds: rights, generatedAt: new Date().toISOString(), mock: true },
    }
    await tx.query('select pg_advisory_xact_lock(73901, hashtext($1::text))', [`${run.source_id}:${input.version}`])
    await tx.query(
      `insert into siso.artifacts (source_id,output_version,seq,kind,body,run_id,parent_artifact_id)
       select $1,$2,coalesce(max(seq),0)+1,'translation',$3::jsonb,$4,$5
         from siso.artifacts where source_id=$1 and output_version=$2`,
      [run.source_id, input.version, JSON.stringify(body), runId, pinned.artifactId],
    )
    await tx.query("update siso.attempts set outcome='succeeded' where id=$1", [attempt.id])
    await tx.query("update siso.runs set status='succeeded', finalized_at=now() where id=$1", [runId])
  })
}

export function createTranslationTask(pool: Pool): Task {
  return async (payload, helpers) => {
    const { runId } = z.object({ runId: z.uuid() }).parse(payload)
    try {
      await processTranslation(pool, runId)
    } catch (error) {
      if (helpers.job.attempts >= helpers.job.max_attempts) {
        await withTx(pool, async tx => {
          const run = await lockRun(tx, runId)
          if (run && ['pending', 'running'].includes(run.status)) await failRun(tx, runId, 'retry_exhausted')
        })
      }
      throw error
    }
  }
}
