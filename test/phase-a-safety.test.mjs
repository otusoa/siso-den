// Phase A 安全性ロジックのオフライン単体テスト（DB・ブラウザ・外部通信不要）
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MOCK_EVALUATION_BANNER, MOCK_CANDIDATE_BLOCK_MESSAGE, UNVERIFIED_EVALUATION_BANNER,
  buildRouteSeriesQuery, classifyEvaluationOrigin, isMockEvaluationSignal,
  resolveRevisionSaveBase, routeSeriesChanged,
} from '../apps/web/src/utils/phase-a-safety.ts'

test('A-1: 防衛経路のURL復元クエリは watch の変更前 oldSourceId / oldBaseId だけから組み立てる', () => {
  // 現在 route.query が切替先 (id=2, artifact=B) に変わっていても、old 引数 (1, A) からは旧URLが作られる
  const restoreQuery = buildRouteSeriesQuery('1', 'old-alto-A')
  assert.deepEqual(restoreQuery, { id: '1', artifact: 'old-alto-A' })
  assert.notEqual(restoreQuery.id, '2')
  assert.deepEqual(buildRouteSeriesQuery(undefined, undefined), {})
  assert.deepEqual(buildRouteSeriesQuery(['3'], ['old']), { id: '3', artifact: 'old' })
})

test('A-1: routeSeriesChanged は文字列・undefined・配列の query 差を正しく比較する', () => {
  assert.equal(routeSeriesChanged({ id: '1', artifact: 'A' }, { id: '1', artifact: 'A' }), false)
  assert.equal(routeSeriesChanged({ id: '1', artifact: 'B' }, { id: '1', artifact: 'A' }), true)
  assert.equal(routeSeriesChanged({ id: '2', artifact: 'A' }, { id: '1', artifact: 'A' }), true)
  assert.equal(routeSeriesChanged({ id: '1' }, { id: undefined }), true)
  assert.equal(routeSeriesChanged({ id: ['1'] }, { id: '1' }), false)
})

test('A-1: エディタの系列とURLの系列が違うときは baseVersionId が両方 null でも保存先を拒否する', () => {
  // 両系列とも head（baseVersionId）が null のケース: 旧系列Aの原稿を新系列Bへ初回保存しようとする状況
  const mismatchBothNull = resolveRevisionSaveBase({
    editorBaseArtifactId: 'alto-A',
    routeBaseArtifactId: 'alto-B',
  })
  assert.equal(mismatchBothNull.ok, false)
  assert.equal('targetBaseArtifactId' in mismatchBothNull && mismatchBothNull.targetBaseArtifactId === 'alto-B', false)

  // URL復元後（一致）のときだけ、エディタの系列Aを保存先に返す
  const matched = resolveRevisionSaveBase({ editorBaseArtifactId: 'alto-A', routeBaseArtifactId: 'alto-A' })
  assert.deepEqual(matched, { ok: true, targetBaseArtifactId: 'alto-A' })

  // 読込途中（editorBase未設定）やURL側欠落は安全側に倒して拒否
  assert.equal(resolveRevisionSaveBase({ editorBaseArtifactId: '', routeBaseArtifactId: 'alto-A' }).ok, false)
  assert.equal(resolveRevisionSaveBase({ editorBaseArtifactId: 'alto-A', routeBaseArtifactId: undefined }).ok, false)
})

test('A-1 CR-1: 読み込み遅延の間は editorBaseArtifactId 未確定のため保存が拒否され、本文反映後にだけ確定する', () => {
  // headの baseVersionId が先に設定されていても、本文を取得中で editorBaseArtifactId が空なら拒否される
  const statesDuringDelayedLoad = [
    { editorBaseArtifactId: '', routeBaseArtifactId: 'alto-A' },
    { editorBaseArtifactId: null, routeBaseArtifactId: 'alto-A' },
  ]
  for (const state of statesDuringDelayedLoad) {
    const result = resolveRevisionSaveBase(state)
    assert.equal(result.ok, false)
    assert.equal('reason' in result && result.reason.includes('読み込み'), true)
  }
  // 本文・マークの反映完了後に系列Aが確定したら、系列Aの保存先だけを返す
  assert.deepEqual(
    resolveRevisionSaveBase({ editorBaseArtifactId: 'alto-A', routeBaseArtifactId: 'alto-A' }),
    { ok: true, targetBaseArtifactId: 'alto-A' },
  )
})

test('A-3: 既知のモック識別子は promptVersion または model のどちらに現れてもモックと判定し、候補転記を禁止する', () => {
  for (const input of [
    { promptVersion: 'qa07-product-mock-v1', model: 'local-evaluation-mock@v1' },
    { promptVersion: 'qa07-product-mock-v1', model: null },
    { promptVersion: null, model: 'local-evaluation-mock@v1' },
    { promptVersion: 'some-prompt-MOCK-v2', model: 'other-model' },
  ]) {
    const origin = classifyEvaluationOrigin(input)
    assert.equal(origin.kind, 'mock')
    assert.equal(origin.isMock, true)
    assert.equal(origin.canTransferCandidates, false)
    assert.equal(origin.label, MOCK_EVALUATION_BANNER)
    assert.equal(origin.candidateBlockReason, MOCK_CANDIDATE_BLOCK_MESSAGE)
    assert.equal(origin.label, 'モック評価（検証用・AIによる実評価ではありません）')
  }
  assert.equal(isMockEvaluationSignal('local-evaluation-mock@v1'), true)
})

test('A-3: promptVersion や model が欠けて出所を判定できないときは安全側（転記不可・警告表示）に倒す', () => {
  for (const input of [
    { promptVersion: null, model: null },
    { promptVersion: 'ocr-qa-image-v2+json-array-v1', model: null },
    { promptVersion: undefined, model: 'kimi-k3.1-pro' },
    { promptVersion: '', model: '' },
    { promptVersion: 'ocr-qa-image-v2+json-array-v1', model: 'local-unknown-provider' },
  ]) {
    const origin = classifyEvaluationOrigin(input)
    assert.equal(origin.kind, 'unverified')
    assert.equal(origin.canTransferCandidates, false)
    assert.equal(origin.label, UNVERIFIED_EVALUATION_BANNER)
  }
})

test('A-3: promptVersion と model の両方が非モックと確認できた場合のみ候補転記を許可する', () => {
  const origin = classifyEvaluationOrigin({ promptVersion: 'ocr-qa-image-v2+json-array-v1', model: 'kimi-k3.1-pro' })
  assert.equal(origin.kind, 'external')
  assert.equal(origin.isMock, false)
  assert.equal(origin.canTransferCandidates, true)
  assert.equal(origin.label, '')
})
