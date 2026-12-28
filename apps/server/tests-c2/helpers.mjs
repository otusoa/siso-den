import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID, createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { Pool } from 'pg'

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
export const sha256Hex = (s) => createHash('sha256').update(s).digest('hex')

export const ADMIN_DB_URL = process.env.C2_TEST_ADMIN_DB_URL ?? 'postgresql://siso_admin:siso_admin_local@127.0.0.1:55433/siso_c2_test'
export const APP_DB_URL = process.env.C2_TEST_APP_DB_URL ?? 'postgresql://siso_app:siso_app_local@127.0.0.1:55433/siso_c2_test'

for (const url of [ADMIN_DB_URL, APP_DB_URL]) {
  const u = new URL(url)
  if (u.hostname !== '127.0.0.1' || !u.pathname.endsWith('_test')) {
    throw new Error(`C2テストはローカルの専用 *_test DB のみ許可します: ${u.pathname}`)
  }
}

export function makePools() {
  return {
    admin: new Pool({ connectionString: ADMIN_DB_URL, max: 10, connectionTimeoutMillis: 5000 }),
    app: new Pool({ connectionString: APP_DB_URL, max: 20, connectionTimeoutMillis: 5000 }),
  }
}

export function defaultStorageRoot() {
  const dir = join(repoRoot, '.data', 'c2-test-storage')
  mkdirSync(join(dir, 'originals'), { recursive: true })
  return dir
}

// Python (ocr_alto.convert_bytes + PIL) を1回実行して、XSD検証と raw→ALTO 往復検証を通る本物のALTO XMLとPNG原典を作る
function buildImageAndAlto(rawXml) {
  const py = process.platform === 'win32'
    ? join(repoRoot, '.data', 'ocr-env', 'Scripts', 'python.exe')
    : join(repoRoot, '.data', 'ocr-env', 'bin', 'python')
  const script = `
import io, json, sys
from pathlib import Path
from PIL import Image
sys.path.insert(0, str(Path(sys.argv[1]) / 'lib'))
from ocr_alto import convert_bytes, schema_from_files
repo = Path(sys.argv[1])
schema = schema_from_files(repo / '.data/xsd/alto-4-4.xsd', repo / '.data/xsd/xlink.xsd')
req = json.loads(sys.stdin.buffer.read().decode('utf-8'))
alto_bytes, _ = convert_bytes(req['rawXml'].encode('utf-8'), 1, False, schema)
buf = io.BytesIO()
Image.new('RGB', (200, 160), (245, 245, 240)).save(buf, format='PNG')
sys.stdout.buffer.write(json.dumps({'pngBase64': buf.getvalue().hex(), 'altoXml': alto_bytes.decode('utf-8')}, ensure_ascii=True).encode('utf-8'))
`
  const res = spawnSync(py, ['-I', '-X', 'utf8', '-c', script, repoRoot], { input: JSON.stringify({ rawXml }), encoding: 'utf8' })
  if (res.status !== 0) throw new Error(`fixture python failed: ${res.stderr}`)
  const parsed = JSON.parse(res.stdout.trim())
  return { pngBytes: Buffer.from(parsed.pngBase64, 'hex'), altoXml: parsed.altoXml }
}

const escXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export async function seedC2Fixture(admin, storageRoot, opts = {}) {
  const tag = randomUUID().slice(0, 8)
  const text1 = opts.text1 ?? '潮の香り'
  const text2 = opts.text2 ?? '神と人の間'
  const rawXml = `<OCRDATASET>\n<PAGE IMAGENAME="p1.png" WIDTH="200" HEIGHT="160">\n  <TEXTBLOCK CONF="0.99">\n    <LINE TYPE="本文" X="20" Y="20" WIDTH="120" HEIGHT="24" CONF="0.98" PRED_CHAR_CNT="4" PRED_MARKDOWN="0" ORDER="0" STRING="${escXml(text1)}" />\n  </TEXTBLOCK>\n  <TEXTBLOCK CONF="0.99">\n    <LINE TYPE="本文" X="20" Y="70" WIDTH="120" HEIGHT="24" CONF="0.98" PRED_CHAR_CNT="5" PRED_MARKDOWN="0" ORDER="1" STRING="${escXml(text2)}" />\n  </TEXTBLOCK>\n</PAGE>\n</OCRDATASET>`
  const { pngBytes, altoXml } = buildImageAndAlto(rawXml)
  const origId = randomUUID()
  const pngSha = sha256Hex(pngBytes)
  mkdirSync(join(storageRoot, 'originals'), { recursive: true })
  writeFileSync(join(storageRoot, 'originals', origId), pngBytes, { flag: 'wx' })

  const ownerId = `own_${tag}`
  const actorId = `act_${tag}`
  await admin.query(
    `insert into siso.auth_user (id, name, email, email_verified, role, stopped, created_at, updated_at) values
     ($1, 'Owner', $3, true, 'owner', false, now(), now()),
     ($2, 'Actor', $4, true, $5, false, now(), now())`,
    [ownerId, actorId, `${ownerId}@example.invalid`, `${actorId}@example.invalid`, opts.role || 'researcher'],
  )
  const visibility = opts.visibility || 'researcher'
  const sourceId = (await admin.query(`insert into siso.sources (title, visibility) values ($1, $2) returning id`, [`C2合成史料-${tag}`, visibility])).rows[0].id
  await admin.query(`insert into siso.source_revisions (source_id, version, body, metadata) values ($1, 1, $2, '{}'::jsonb)`, [sourceId, `本文-${tag}`])
  await admin.query(
    `insert into siso.original_files (id, source_id, version, filename, size, sha256, mime_type) values ($1,$2,1,'synthetic.png',$3,$4,'image/png')`,
    [origId, sourceId, pngBytes.length, pngSha],
  )
  const ocrRunId = (await admin.query(
    `insert into siso.runs (kind, source_id, input_version, original_file_id, status, created_by) values ('ocr',$1,1,$2,'succeeded',$3) returning id`,
    [sourceId, origId, actorId],
  )).rows[0].id

  const rawPage = `<ndlocr>${rawXml}</ndlocr>` // raw XML本体は python 側の rawXml を使う（pages.xml も同じ rawXml にする）
  void rawPage
  const mkPages = (xml) => [{ page: 1, xml, width: 200, height: 160, renderScale: 1, vertical: false, sha256: sha256Hex(xml) }]
  // input.ts / python は ocr_raw ページの xml を convert_bytes に渡すため、raw.body.pages[].xml に rawXml を入れる
  const rawBody = { inputOriginalFileId: origId, inputSha256: pngSha, pages: mkPages(rawXml) }
  const altoBody = { inputOriginalFileId: origId, inputSha256: pngSha, pages: mkPages(altoXml) }
  const rawId = (await admin.query(
    `insert into siso.artifacts (source_id, output_version, seq, kind, body, run_id) values ($1,1,1,'ocr_raw',$2::jsonb,$3) returning id`,
    [sourceId, JSON.stringify(rawBody), ocrRunId],
  )).rows[0].id
  const altoId = (await admin.query(
    `insert into siso.artifacts (source_id, output_version, seq, kind, body, run_id) values ($1,1,2,'ocr_alto',$2::jsonb,$3) returning id`,
    [sourceId, JSON.stringify(altoBody), ocrRunId],
  )).rows[0].id

  return { tag, ownerId, actorId, sourceId, inputVersion: 1, originalFileId: origId, originalSha256: pngSha, ocrRunId, rawId, altoId, visibility }
}

export async function ensureC2Budget(admin, limitCents = 200) {
  const existing = (await admin.query(`select id from siso.budgets where label='c2:transfer:budget'`)).rows
  let id = existing[0]?.id
  if (!id) id = (await admin.query(`insert into siso.budgets (label, limit_cents) values ('c2:transfer:budget', $1) returning id`, [limitCents])).rows[0].id
  await admin.query(`update siso.budgets set limit_cents=$1, reserved_cents=0, used_cents=0, uncertain_cents=0 where id=$2`, [limitCents, id])
  process.env.SISO_C2_TRANSFER_BUDGET_ID = id
  return id
}

export async function resetBudgetCounters(admin, budgetId, limitCents = 200) {
  await admin.query(`update siso.budgets set limit_cents=$1, reserved_cents=0, used_cents=0, uncertain_cents=0 where id=$2`, [limitCents, budgetId])
}

export function makeTestProfileBody(profileKey, overrides = {}) {
  const future = Date.now() + 86_400_000
  return {
    profileKey,
    route: 'gateway',
    gateway: {
      id: 'opencode-gateway', operator: 'OpenCode', origin: 'https://opencode.ai', verified: true, reviewDueAtMs: future,
      retention: { inference: 'zero', monitoring: 'zero', abuse: 'zero', cacheFiles: 'none' },
      trainingPolicy: 'not-used', zdrSupported: true, zdrEnabled: true, processingRegions: ['jp', 'sg'],
      evidenceUrls: ['https://example.invalid/opencode-terms'], verifiedBy: 'owner', verifiedAtMs: Date.now() - 1000,
    },
    finalProvider: {
      id: 'moonshot-ai', organization: 'Moonshot AI', origin: 'https://api.moonshot.ai', verified: true, reviewDueAtMs: future,
      retention: { inference: 'zero', monitoring: 'zero', abuse: 'zero', cacheFiles: 'none' },
      trainingPolicy: 'not-used', zdrSupported: true, zdrEnabled: true, processingRegions: ['jp'],
      evidenceUrls: ['https://example.invalid/moonshot-terms'], verifiedBy: 'owner', verifiedAtMs: Date.now() - 1000,
    },
    endpointOrigin: 'https://opencode.ai',
    apiType: 'openai-chat-completions',
    modelId: 'kimi-k2-c2-test-model',
    expectedModelVersion: 'kimi-k2-c2-test-model-v1',
    allowedPurposes: ['ocr_evaluate'],
    allowedDataClassifications: ['normal'],
    unverifiedFields: [],
    reviewDueAtMs: future,
    evidenceRefs: [{ id: 'ev-contract', uri: 'https://example.invalid/contract' }],
    secretRef: 'env:C2_DUMMY_BEARER',
    ...overrides,
  }
}

export function permitRightsInput(sourceId, opts = {}) {
  return {
    sourceId,
    rules: [{
      effect: 'permit', action: 'external-ai-transfer', evidenceIds: ['ev1'],
      ...(opts.providerIds ? { providerIds: opts.providerIds } : { providerIds: ['moonshot-ai'] }),
      ...(opts.ruleExtra || {}),
    }],
    evidence: [{
      id: 'ev1', basisType: 'license-permission', uri: 'https://example.invalid/rights-evidence',
      verifiedBy: 'owner', verifiedAtMs: Date.now() - 1000, reviewDueAtMs: opts.evidenceReviewDueAtMs ?? (Date.now() + 86_400_000),
      ...(opts.evidenceArtifactId ? { evidenceArtifactId: opts.evidenceArtifactId } : {}),
    }],
  }
}

export function actorOf(fx, role = 'researcher', id = fx.actorId) {
  return { id, role, stopped: false }
}

export function previewRequestFor(fx, profileKey, overrides = {}) {
  return {
    inputVersion: fx.inputVersion,
    ocrRunId: fx.ocrRunId,
    altoArtifactId: fx.altoId,
    profileKey,
    purpose: 'ocr_evaluate',
    targets: [{ lineId: 'line_1', page: 1 }],
    display: 'markers', paddingX: 24, paddingY: 12,
    ...overrides,
  }
}

export { resolve }
