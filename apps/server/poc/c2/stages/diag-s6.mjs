import dns from 'node:dns/promises'
import { spawn } from 'node:child_process'
import { makePools } from '../src/lib.mjs'
import { seedSyntheticBase } from '../src/fixtures.mjs'
import { insertRightsRevision } from '../src/rights.mjs'
import { insertProfileRevision } from '../src/provider-profile.mjs'
import { ensureAccountForBudget } from '../src/budget-safe.mjs'
import { createPreview, confirmPreview, makeC2ProfileBody } from '../src/c2-service.mjs'
import { processRun } from '../src/c2-worker.mjs'

const pools = makePools()
const stubIp = (await dns.lookup('stub', { all: true }))[0].address
const evFuture = () => [{ id: 'ev1', basis: 'explicit-permission', sourceUri: 'https://e.invalid', verifiedAtMs: Date.now() - 1000, reviewDueAtMs: Date.now() + 3600_000 }]

async function mk(tag) {
  const base = await seedSyntheticBase(pools.admin, { tag, budgetLimitCents: 1000 })
  const pk = `prof-${base.tag}`
  await insertProfileRevision({ id: base.ownerId, pool: pools.admin }, pools.admin, makeC2ProfileBody(pk, 'c2-model-a'))
  await insertRightsRevision(pools.admin, { subjectKey: `source:${base.sourceId}`, rules: [{ action: 'external-ai-transfer', effect: 'permit', evidenceIds: ['ev1'], providerIds: [pk] }], evidence: evFuture() })
  const label = `c2:acct:${base.tag}`
  await ensureAccountForBudget(pools.admin, { label, limitCents: 1000 })
  const ps = `ps-${base.tag}`
  await pools.admin.query(`insert into c2_poc.price_master_current (scope, version) values ($1,'price-v1')`, [ps])
  const pv = await createPreview(pools.app, base.actorId, { inputVersion: 1, ocrRunId: base.ocrRunId, profileKey: pk, purpose: 'ocr_evaluate', priceScope: ps, budgetAccountLabel: label, budgetLimitCents: 1000, maxRequestCents: 100, targets: [{ lineId: 'line-1', page: 1 }] })
  const c = await confirmPreview(pools.app, { previewId: pv.previewId, actorId: base.actorId, presentedDigest: pv.previewDigest, consentAccepted: true })
  return c.runId
}

const REPO = '/mnt/host/c/Users/otuso/pull-request/siso-den'
const r1 = await mk('diag_parent')
const t0 = Date.now()
const res1 = await processRun({ pool: pools.app, runId: r1, apiKey: process.env.C2_DUMMY_BEARER, timeoutMs: 8000, resolver: async () => [stubIp], transport: { stubIp, stubPort: 8080, dnsPolicy: 'poc-stub-pin', allowedStubIps: [stubIp] } })
console.log('PARENT ms=', Date.now() - t0, JSON.stringify(res1))

for (const mode of ['none', 'self_kill_after_pre_record', 'self_kill_after_dispatch', 'self_kill_after_response']) {
  const runId = await mk(`diag_${mode}`)
  const t1 = Date.now()
  await new Promise((resolve) => {
    const ch = spawn(process.execPath, ['--experimental-strip-types', `${REPO}/apps/server/poc/c2/src/worker-child-cli.mjs`, runId, mode, '8000', stubIp], { env: process.env })
    let out = '', err = ''
    ch.stdout.on('data', (d) => { out += d })
    ch.stderr.on('data', (d) => { err += d })
    const to = setTimeout(() => { console.log('MODE', mode, 'TIMED OUT 25s, out=', out, 'err=', err.slice(-300)); ch.kill('SIGKILL'); resolve() }, 25000)
    ch.on('close', (code, sig) => { clearTimeout(to); console.log('MODE', mode, 'ms=', Date.now() - t1, 'exit=', code, 'sig=', sig, 'out=', out.trim().slice(-300), 'errTail=', err.trim().slice(-400)); resolve() })
  })
}
await pools.admin.end(); await pools.app.end()
process.exit(0)
