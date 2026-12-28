import { randomUUID } from 'node:crypto'
import { finalizePayloadHash, sha256Hex } from '../../../src/evaluation/manifest.ts'

// 合成1x1 PNG（テスト専用の固定バイト列）
export const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

export async function seedSyntheticBase(admin, opts = {}) {
  const label = opts.tag || 'syn'
  const tag = `${label}_${randomUUID().slice(0, 8)}`
  const visibility = opts.visibility || 'researcher'
  const actorId = `u_${tag}`
  const ownerId = `own_${tag}`
  const sourceRes = await admin.query(`insert into siso.auth_user (id, name, email, email_verified, role, stopped, created_at, updated_at) values ($1,$2,$3,true,$4,false,now(),now()), ($5,'Owner',$6,true,'owner',false,now(),now()) returning id`, [actorId, 'Researcher', `${actorId}@example.invalid`, opts.role || 'researcher', ownerId, `${ownerId}@example.invalid`])
  void sourceRes
  const source = (await admin.query(`insert into siso.sources (title, visibility) values ($1,$2) returning id, current_version`, [`合成史料-${tag}`, visibility])).rows[0]
  await admin.query(`insert into siso.source_revisions (source_id, version, body, metadata) values ($1, 1, $2, $3::jsonb)`, [source.id, `合成本文-${tag}`, JSON.stringify({ synthetic: true, namespace: opts.namespace || 'synthetic-general' })])
  const orig = (await admin.query(`insert into siso.original_files (id, source_id, version, filename, size, sha256, mime_type) values (gen_random_uuid(), $1, 1, 'synthetic.png', 68, $2, 'image/png') returning id, sha256`, [source.id, sha256Hex(`original-bytes-${tag}`)])).rows[0]
  const ocrRun = (await admin.query(`insert into siso.runs (kind, source_id, input_version, original_file_id, status, created_by) values ('ocr', $1, 1, $2, 'succeeded', $3) returning id`, [source.id, orig.id, actorId])).rows[0]
  const mkBody = (kind) => ({
    inputOriginalFileId: orig.id,
    inputSha256: orig.sha256,
    pages: [{ page: 1, xml: `<synthetic kind="${kind}" tag="${tag}"/>`, width: 100, height: 100, renderScale: 1, sha256: sha256Hex(`xml-${kind}-${tag}`) }],
    lines: [
      { id: 'line-1', page: 1, rect: [0, 0, 50, 50], text: opts.ocrText ?? '潮の香り' },
      { id: 'line-2', page: 1, rect: [0, 60, 50, 30], text: opts.ocrText2 ?? '神と人の間' },
    ],
  })
  const rawBody = mkBody('raw')
  const altoBody = mkBody('alto')
  const raw = (await admin.query(`insert into siso.artifacts (source_id, output_version, seq, kind, body, run_id) values ($1,1,1,'ocr_raw',$2::jsonb,$3) returning id, body`, [source.id, JSON.stringify(rawBody), ocrRun.id])).rows[0]
  const alto = (await admin.query(`insert into siso.artifacts (source_id, output_version, seq, kind, body, run_id) values ($1,1,2,'ocr_alto',$2::jsonb,$3) returning id, body`, [source.id, JSON.stringify(altoBody), ocrRun.id])).rows[0]
  const budget = (await admin.query(`insert into siso.budgets (label, limit_cents) values ($1, $2) returning id, limit_cents`, [`c2:poc:${tag}`, opts.budgetLimitCents ?? 100])).rows[0]
  const manifest = finalizePayloadHash({
    manifestVersion: 1,
    promptVersion: 'qa07-product-mock-v1',
    sourceId: source.id,
    inputVersion: 1,
    originalFileId: orig.id,
    originalSha256: orig.sha256,
    ocrRunId: ocrRun.id,
    rawArtifactId: raw.id,
    rawBodySha256: sha256Hex(raw.body ? JSON.stringify(raw.body) : JSON.stringify(rawBody)),
    altoArtifactId: alto.id,
    altoBodySha256: sha256Hex(JSON.stringify(altoBody)),
    budgetId: budget.id,
    display: 'markers',
    paddingX: 24,
    paddingY: 12,
    coordinateBasis: 'rendered_page_pixels',
    pages: [{ page: 1, width: 100, height: 100, pageSizePoints: [100, 100], rotation: 0, renderScale: 1, effectiveDpi: 72 }],
    regions: [{ id: 'r1', page: 1, rect: [0, 0, 50, 50], text: opts.ocrText ?? '潮の香り', textSha256: sha256Hex(opts.ocrText ?? '潮の香り'), imageBase64: TINY_PNG_BASE64, imageSha256: sha256Hex(Buffer.from(TINY_PNG_BASE64, 'base64')), imageWidth: 1, imageHeight: 1, cropOrigin: [0, 0], cropSize: [50, 50], gutter: 0, pageFromImageOffset: [0, 0], cropTargetRect: [0, 0, 50, 50] }],
  })
  // PostgreSQLの body::text はキー整形されるため、DBへ書き戻した後の実表現でhashを合わせる
  const rawText = (await admin.query(`select body::text as t from siso.artifacts where id=$1`, [raw.id])).rows[0].t
  const altoText = (await admin.query(`select body::text as t from siso.artifacts where id=$1`, [alto.id])).rows[0].t
  const fixed = finalizePayloadHash({ ...manifest, rawBodySha256: sha256Hex(rawText), altoBodySha256: sha256Hex(altoText) })
  return { tag, actorId, ownerId, sourceId: source.id, version: 1, original: orig, ocrRunId: ocrRun.id, raw, alto, budget, manifest: fixed }
}
