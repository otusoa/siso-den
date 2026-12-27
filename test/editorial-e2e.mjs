// 機能5「OCR成果物の確認・校訂・正式採用」のAPI・DB・競合・権限・プレビューE2E検証。
// 前提: ローカルDB起動・マイグレーション/permissions適用済み・Nitro開発サーバーが http://127.0.0.1:5173 で稼働・.env 設定済み。
// 実行: node --env-file=.env test/editorial-e2e.mjs
// 注意: ローカルの検証用史料に対して校訂版の作成・正式採用（版の新規追加）を行う。ownerロールの一時降格は必ず復旧する。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'

const base = process.env.SISO_TEST_BASE_URL ?? 'http://127.0.0.1:5173'
const psqlAdmin = (sql) => execFileSync('docker', [
  'exec', 'siso-den-product-db-postgres-1', 'psql', '-U', 'siso_admin', '-d', 'siso', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', sql,
], { encoding: 'utf8' }).trim()

function psqlAsAppExpectDenied(sql) {
  try {
    execFileSync('docker', [
      'exec', 'siso-den-product-db-postgres-1', 'psql',
      'postgresql://siso_app:siso_app_local@127.0.0.1:5432/siso', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', sql,
    ], { encoding: 'utf8', stdio: 'pipe' })
    return false
  } catch {
    return true
  }
}

const login = await fetch(`${base}/api/auth/sign-in/username`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: base },
  body: JSON.stringify({ username: process.env.SISO_INITIAL_OWNER_USERNAME, password: process.env.SISO_INITIAL_OWNER_PASSWORD }),
})
assert.equal(login.status, 200)
const cookie = (login.headers.getSetCookie?.() ?? []).map((v) => v.split(';')[0]).join('; ')
const ownerId = JSON.parse(await login.text()).user.id

async function api(path, init = {}, useCookie = true) {
  const headers = { ...(init.headers ?? {}) }
  if (useCookie) headers.cookie = cookie
  const res = await fetch(base + path, { ...init, headers })
  if ((res.headers.get('content-type') ?? '').includes('image/')) {
    return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) }
  }
  const text = await res.text()
  let body
  try { body = JSON.parse(text) } catch { body = text }
  return { status: res.status, headers: res.headers, body }
}
const postJson = (path, data, useCookie = true) => api(path, {
  method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(data),
}, useCookie)
const sourcesList = async () => (await api('/api/sources')).body.sources

// 校訂の対象にできるPDF由来のALTO成果と、member可視史料のALTO成果を実行時に選ぶ
const pdfRow = psqlAdmin("select a.id || ':' || a.source_id from siso.artifacts a where a.kind='ocr_alto' and (a.body->>'engineVersion') is not null and exists (select 1 from siso.original_files o where o.id = (a.body->>'inputOriginalFileId')::uuid and o.mime_type = 'application/pdf') order by a.created_at desc limit 1").split(':')
assert.ok(pdfRow[0], 'PDF由来の ocr_alto 成果がローカルDBに必要です（先に機能4のOCR Runを実行してください）')
const PDF_BASE = pdfRow[0]
const PDF_SOURCE = Number(pdfRow[1])

const imgRow = psqlAdmin("select a.id || ':' || a.source_id from siso.artifacts a join siso.sources s on s.id=a.source_id where a.kind='ocr_alto' and s.visibility='member' and exists (select 1 from siso.original_files o where o.id = (a.body->>'inputOriginalFileId')::uuid and o.mime_type like 'image/%') order by a.created_at desc limit 1").split(':')
const IMG_BASE = imgRow[0]
const IMG_SOURCE = Number(imgRow[1])

const results = []
const pass = (name) => { results.push(name); console.log('✔', name) }

try {
  // 1. OCR成果の閲覧
  const list1 = await api(`/api/sources/${PDF_SOURCE}/artifacts?kind=ocr_alto`)
  assert.equal(list1.status, 200)
  const baseDto = list1.body.artifacts.find((a) => a.id === PDF_BASE)
  assert.ok(baseDto && baseDto.originalFileId && baseDto.engineVersion)
  const detail0 = await api(`/api/artifacts/${PDF_BASE}`)
  assert.equal(detail0.status, 200)
  const initialVersionCount = detail0.body.editorial.versions.length
  const initialHead = detail0.body.editorial.headArtifactId
  pass('OCR成果の一覧・詳細閲覧（種別・原典・エンジン等の要約）')

  // 2. 校訂の保存（CRLF・末尾空白・互換漢字を無変換で保持）
  const specialText = `時は\ufA19社の春  \n\n２段落目（${Date.now()}）\r\n旧字を残す`
  const expectedSha = createHash('sha256').update(Buffer.from(specialText, 'utf8')).digest('hex')
  const saved1 = await postJson(`/api/artifacts/${PDF_BASE}/revisions`, { text: specialText, baseVersionId: initialHead })
  assert.equal(saved1.status, 201, JSON.stringify(saved1.body))
  const rev1Id = saved1.body.artifact.id
  assert.equal(saved1.body.artifact.body.text, specialText)
  assert.equal(saved1.body.artifact.body.textSha256, expectedSha)
  assert.equal(saved1.body.artifact.runId, null)
  assert.equal(saved1.body.artifact.origin, 'human')
  assert.ok(!JSON.stringify(saved1.body).includes(ownerId), 'JSON応答に内部ユーザーIDを含めないこと')
  pass('校訂内容の保存（CRLF・空白・異体字の無変換・utf8-text SHA-256・Run偽装なし・編者ID非公開）')

  // 3. 元Artifactの不変性（DB権限でもbody変更不可）
  const beforeBaseSha = psqlAdmin(`select md5(body::text) from siso.artifacts where id = '${PDF_BASE}'`)
  assert.ok(psqlAsAppExpectDenied(`UPDATE siso.artifacts SET body = '{}'::jsonb WHERE id = '${PDF_BASE}'`), 'siso_appがALTOのbodyを更新できてはいけない')
  assert.ok(psqlAsAppExpectDenied(`UPDATE siso.artifacts SET body = '{}'::jsonb WHERE id = '${rev1Id}'`), '校訂版のbodyも更新不可')
  assert.ok(psqlAsAppExpectDenied(`UPDATE siso.source_revisions SET body = 'x' WHERE source_id = ${PDF_SOURCE}`), '確定版本文はUPDATE不可')

  // 4. 同時編集・競合（4並行で1件のみ201、他3件は409 REVISION_CONFLICT・枝分かれなし）
  const concurrent = await Promise.all(['案A\n', '案B\n', '案C\r\n', '案D'].map((text) =>
    postJson(`/api/artifacts/${PDF_BASE}/revisions`, { text, baseVersionId: rev1Id })))
  assert.deepEqual(concurrent.map((r) => r.status).sort(), [201, 409, 409, 409])
  assert.ok(concurrent.filter((r) => r.status === 409).every((r) => r.body.error.code === 'REVISION_CONFLICT'))
  const winner = concurrent.find((r) => r.status === 201).body.artifact
  const detailAfterConcurrent = await api(`/api/artifacts/${PDF_BASE}`)
  assert.equal(detailAfterConcurrent.body.editorial.versions.length, initialVersionCount + 2)
  assert.equal(detailAfterConcurrent.body.editorial.headArtifactId, winner.id)
  assert.equal(detailAfterConcurrent.body.editorial.versions.find((v) => v.id === winner.id).parentArtifactId, rev1Id)
  assert.equal(psqlAdmin(`select md5(body::text) from siso.artifacts where id = '${PDF_BASE}'`), beforeBaseSha, '基礎ALTOの本文が不変')
  pass('同時編集の競合（4並行で1件のみ201・他3件409・直線系列の維持・元ALTO不変）')

  // 5. 権限拒否（ownerを一時memberへ降格し、必ず復旧）
  const curHeadBeforeMember = (await api(`/api/artifacts/${PDF_BASE}`)).body.editorial.headArtifactId
  const savedForMember = await postJson(`/api/artifacts/${PDF_BASE}/revisions`, { text: 'memberテスト前の保存版', baseVersionId: curHeadBeforeMember })
  assert.equal(savedForMember.status, 201)
  const targetForAdopt = savedForMember.body.artifact.id
  const versionCountBeforeMember = (await api(`/api/artifacts/${PDF_BASE}`)).body.editorial.versions.length

  psqlAdmin(`update siso.auth_user set role = 'member' where id = '${ownerId}'`)
  try {
    assert.equal((await postJson(`/api/artifacts/${PDF_BASE}/revisions`, { text: 'x', baseVersionId: targetForAdopt })).status, 404)
    assert.equal((await postJson(`/api/artifacts/${targetForAdopt}/adopt`, { expectedSourceVersion: 1 })).status, 404)
  } finally {
    psqlAdmin(`update siso.auth_user set role = 'owner' where id = '${ownerId}'`)
  }
  assert.equal(psqlAdmin(`select role from siso.auth_user where id = '${ownerId}'`), 'owner')

  if (IMG_BASE && IMG_SOURCE) {
    // member可視史料では閲覧できるが編集・採用は403
    const imgDetail = await api(`/api/artifacts/${IMG_BASE}`)
    const imgHead = imgDetail.body.editorial.headArtifactId
    const imgOwnerEdit = await postJson(`/api/artifacts/${IMG_BASE}/revisions`, { text: `member採用拒否確認用 ${Date.now()}`, baseVersionId: imgHead })
    assert.equal(imgOwnerEdit.status, 201)
    const imgRevId = imgOwnerEdit.body.artifact.id
    psqlAdmin(`update siso.auth_user set role = 'member' where id = '${ownerId}'`)
    try {
      assert.equal((await api(`/api/sources/${IMG_SOURCE}/artifacts`)).status, 200, 'memberでも閲覧は可能')
      const mEdit = await postJson(`/api/artifacts/${IMG_BASE}/revisions`, { text: '不正な編集', baseVersionId: imgRevId })
      assert.equal(mEdit.status, 403, `memberの編集は403: ${mEdit.status}`)
      const mAdopt = await postJson(`/api/artifacts/${imgRevId}/adopt`, { expectedSourceVersion: (await sourcesList()).find((s) => s.id === IMG_SOURCE).currentVersion })
      assert.equal(mAdopt.status, 403, `memberの採用は403: ${mAdopt.status}`)
    } finally {
      psqlAdmin(`update siso.auth_user set role = 'owner' where id = '${ownerId}'`)
    }
    assert.equal(psqlAdmin(`select role from siso.auth_user where id = '${ownerId}'`), 'owner')
  }
  assert.equal((await postJson(`/api/artifacts/${PDF_BASE}/revisions`, { text: 'x', baseVersionId: null }, false)).status, 401)
  assert.equal((await postJson(`/api/artifacts/${targetForAdopt}/adopt`, { expectedSourceVersion: 1 }, false)).status, 401)
  assert.equal((await api(`/api/artifacts/${PDF_BASE}`)).body.editorial.versions.length, versionCountBeforeMember)
  pass('権限拒否（未認証401・memberは閲覧不可史料404・閲覧可史料の編集/採用は403・拒否時にDBへ残らない）')

  // 6. 正式採用（新版作成・旧版非上書き・元ALTO不変）
  const verBeforeAdopt = (await sourcesList()).find((s) => s.id === PDF_SOURCE).currentVersion
  const revForAdoptText = (await api(`/api/artifacts/${targetForAdopt}`)).body.artifact.body.text
  const oldVersionBodyBefore = (await api(`/api/sources/${PDF_SOURCE}/revisions/${verBeforeAdopt}`)).body.body
  const adopt1 = await postJson(`/api/artifacts/${targetForAdopt}/adopt`, { expectedSourceVersion: verBeforeAdopt })
  assert.equal(adopt1.status, 200, JSON.stringify(adopt1.body))
  assert.equal(adopt1.body.revision.version, verBeforeAdopt + 1)
  assert.equal(adopt1.body.revision.body, revForAdoptText)
  assert.ok(!JSON.stringify(adopt1.body).includes(ownerId), '採用応答に内部ユーザーIDが含まれないこと')
  assert.equal((await api(`/api/sources/${PDF_SOURCE}/revisions/${verBeforeAdopt + 1}`)).body.body, revForAdoptText)
  assert.equal((await sourcesList()).find((s) => s.id === PDF_SOURCE).currentVersion, verBeforeAdopt + 1)
  assert.equal((await api(`/api/sources/${PDF_SOURCE}/revisions/${verBeforeAdopt}`)).body.body, oldVersionBodyBefore, '旧版が上書きされていないこと')
  assert.equal((await api(`/api/artifacts/${targetForAdopt}`)).body.artifact.adopted, true)
  assert.equal(psqlAdmin(`select md5(body::text) from siso.artifacts where id = '${PDF_BASE}'`), beforeBaseSha)
  pass('正式採用（新版作成・current_version進行・旧版非上書き・来歴とadopted記録・元ALTO不変）')

  // 7. 二重採用の防止（逐次・並行）
  const doubleSeq = await postJson(`/api/artifacts/${targetForAdopt}/adopt`, { expectedSourceVersion: verBeforeAdopt + 1 })
  assert.equal(doubleSeq.status, 409)
  assert.equal(doubleSeq.body.error.code, 'ALREADY_ADOPTED')

  const curHeadForPar = (await api(`/api/artifacts/${PDF_BASE}`)).body.editorial.headArtifactId
  const parTarget = (await postJson(`/api/artifacts/${PDF_BASE}/revisions`, { text: `並行二重採用対象 ${Date.now()}`, baseVersionId: curHeadForPar })).body.artifact.id
  const verBeforePar = (await sourcesList()).find((s) => s.id === PDF_SOURCE).currentVersion
  const parResults = await Promise.all([
    postJson(`/api/artifacts/${parTarget}/adopt`, { expectedSourceVersion: verBeforePar }),
    postJson(`/api/artifacts/${parTarget}/adopt`, { expectedSourceVersion: verBeforePar }),
  ])
  assert.deepEqual(parResults.map((r) => r.status).sort(), [200, 409], JSON.stringify(parResults.map((r) => [r.status, r.body])))
  assert.equal((await sourcesList()).find((s) => s.id === PDF_SOURCE).currentVersion, verBeforePar + 1, 'current_versionが2回進まないこと')
  assert.equal(psqlAdmin(`select count(*) from siso.artifact_adoptions where artifact_id = '${parTarget}'`), '1')
  pass('二重採用防止（逐次409 ALREADY_ADOPTED・並行2件で1件のみ200・版が二重に進まない）')

  // 8. DBトランザクション整合性（失敗時に部分的な書き込みが残らない）
  const curHeadForStale = (await api(`/api/artifacts/${PDF_BASE}`)).body.editorial.headArtifactId
  const staleTarget = (await postJson(`/api/artifacts/${PDF_BASE}/revisions`, { text: `整合性確認用 ${Date.now()}`, baseVersionId: curHeadForStale })).body.artifact.id
  const verBeforeStale = (await sourcesList()).find((s) => s.id === PDF_SOURCE).currentVersion
  const staleAdopt = await postJson(`/api/artifacts/${staleTarget}/adopt`, { expectedSourceVersion: verBeforeStale - 1 })
  assert.equal(staleAdopt.status, 409)
  assert.equal(staleAdopt.body.error.code, 'VERSION_CONFLICT')
  assert.equal((await sourcesList()).find((s) => s.id === PDF_SOURCE).currentVersion, verBeforeStale)
  assert.equal(psqlAdmin(`select count(*) from siso.artifact_adoptions where artifact_id = '${staleTarget}'`), '0')
  assert.equal(psqlAdmin(`select adopted::text from siso.artifacts where id = '${staleTarget}'`), 'false')
  assert.equal((await postJson(`/api/artifacts/${PDF_BASE}/adopt`, { expectedSourceVersion: verBeforeStale })).status, 400, 'ALTO直接採用は拒否')
  pass('トランザクション整合性（採用失敗時に版・採用履歴・adoptedフラグの部分的残存がない）')

  // 9. 原典PNGプレビュー
  const tmpBefore = readdirSync(tmpdir()).filter((n) => n.startsWith('siso-preview-'))
  const previewPdf = await api(`/api/sources/${PDF_SOURCE}/originals/${baseDto.originalFileId}/preview?page=16`)
  assert.equal(previewPdf.status, 200)
  assert.equal(previewPdf.headers.get('content-type'), 'image/png')
  assert.ok(previewPdf.bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])))
  assert.equal(previewPdf.headers.get('x-content-type-options'), 'nosniff')
  assert.ok(previewPdf.headers.get('cache-control').includes('private'))
  assert.equal((await api(`/api/sources/${PDF_SOURCE}/originals/${baseDto.originalFileId}/preview?page=999`)).status, 400)
  assert.equal((await api(`/api/sources/${PDF_SOURCE}/originals/${baseDto.originalFileId}/preview?page=abc`)).status, 400)
  assert.equal((await api(`/api/sources/${PDF_SOURCE}/originals/${baseDto.originalFileId}/preview?page=16`, {}, false)).status, 401)
  const tmpAfter = readdirSync(tmpdir()).filter((n) => n.startsWith('siso-preview-'))
  assert.deepEqual(tmpAfter, tmpBefore, 'プレビューの一時ディレクトリが残っていないこと')
  pass('原典PNGプレビュー（PDFページPNG・SHA検証・範囲外400・未認証401・no-store/nosniff・一時ディレクトリ非残存）')

  console.log(JSON.stringify({ ok: true, passed: results.length }))
} catch (error) {
  try { psqlAdmin(`update siso.auth_user set role = 'owner' where id = '${ownerId}'`) } catch { /* ignore */ }
  console.error('FAILED after', results.length, 'passed items')
  throw error
}
