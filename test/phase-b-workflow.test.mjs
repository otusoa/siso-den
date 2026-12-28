// Phase B 校訂ワークフローのオフライン単体テスト（DB・ブラウザ・外部通信不要）
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_REVIEW_EVIDENCE, isDuplicateInsertion, nextUnreviewedFinding,
  pickLatestAltoId, resolveReviewEvidence,
} from '../apps/web/src/utils/ocr-workflow.ts'
import { recordEvaluationReviewRequestSchema } from '../packages/shared/src/index.ts'

test('B-1: 初期選択は outputVersion・seq が最大の最新ALTO系列（配列順に依存しない）', () => {
  const series = [
    { id: 'old-v1-seq1', outputVersion: 1, seq: 1 },
    { id: 'newest-v2-seq9', outputVersion: 2, seq: 9 },
    { id: 'older-same-version-seq5', outputVersion: 2, seq: 5 },
  ]
  assert.equal(pickLatestAltoId(series), 'newest-v2-seq9')
  assert.equal(pickLatestAltoId([...series].reverse()), 'newest-v2-seq9')
  assert.equal(pickLatestAltoId([]), undefined)
})

test('B-2: 挿入直後の空選択への同一候補の連続挿入だけを重複とみなし、IVS文字列も一致判定できる', () => {
  const candidate = '葛\u{E0101}' // 基底文字＋IVS（UTF-16長は3）
  const lastInsert = { candidate, start: 10, end: 10 + candidate.length }
  assert.equal(isDuplicateInsertion({ start: lastInsert.end, end: lastInsert.end, candidate, lastInsert }), true)
  // 置換（選択範囲あり）は重複挿入の対象外
  assert.equal(isDuplicateInsertion({ start: lastInsert.end, end: lastInsert.end + 1, candidate, lastInsert }), false)
  // 別の候補、またはカーソルを動かした後の挿入は許可
  assert.equal(isDuplicateInsertion({ start: lastInsert.end, end: lastInsert.end, candidate: '葛', lastInsert }), false)
  assert.equal(isDuplicateInsertion({ start: lastInsert.end + 2, end: lastInsert.end + 2, candidate, lastInsert }), false)
  assert.equal(isDuplicateInsertion({ start: 13, end: 13, candidate, lastInsert: null }), false)
})

test('B-3/B-4: 根拠は入力優先・空欄時のみ判断を表す既定文を使い、API契約（trim後1〜2000字）を満たす', () => {
  assert.equal(resolveReviewEvidence('confirmed', '  原典の字形を自分で確認した  '), '  原典の字形を自分で確認した  ')
  assert.equal(resolveReviewEvidence('dismissed', ''), DEFAULT_REVIEW_EVIDENCE.dismissed)
  assert.equal(resolveReviewEvidence('confirmed', '   '), DEFAULT_REVIEW_EVIDENCE.confirmed)
  for (const judgment of ['confirmed', 'held', 'dismissed']) {
    const parsed = recordEvaluationReviewRequestSchema.safeParse({
      regionId: 'r1', findingId: 'f1', judgment, evidence: resolveReviewEvidence(judgment, ''),
    })
    assert.equal(parsed.success, true, judgment)
  }
  // 自動生成文は研究者が原典照合済みである等の未確認の事実を書かない
  for (const text of Object.values(DEFAULT_REVIEW_EVIDENCE)) {
    assert.equal(/照合.*(した|済)/.test(text), false)
  }
})

test('B-3: 次の未確認所見は現在位置の後ろから折り返して選び、未確認がなければ undefined を返す', () => {
  const items = [
    { id: 'f1', regionId: 'r1', reviewed: true },
    { id: 'f2', regionId: 'r1', reviewed: true },
    { id: 'f3', regionId: 'r1', reviewed: false },
  ]
  const keyOf = item => item.id
  const unreviewed = item => !item.reviewed
  assert.equal(nextUnreviewedFinding(items, items[0], unreviewed, keyOf)?.id, 'f3')
  assert.equal(nextUnreviewedFinding(items, items[2], unreviewed, keyOf), undefined, '自分自身しか未確認でなければ移動しない')
  // 末尾の所見から折り返して先頭側の未確認へ戻る
  const wrap = [
    { id: 'a', reviewed: false },
    { id: 'b', reviewed: true },
    { id: 'c', reviewed: false },
  ]
  assert.equal(nextUnreviewedFinding(wrap, wrap[2], unreviewed, keyOf)?.id, 'a')
  assert.equal(nextUnreviewedFinding(wrap.map(i => ({ ...i, reviewed: true })), items[0], unreviewed, keyOf), undefined)
})
