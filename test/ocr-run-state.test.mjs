// OCR実行状態の表示判定ロジックのオフライン単体テスト（DB・ブラウザ不要）
import test from 'node:test'
import assert from 'node:assert/strict'
import { isOcrActive, isOcrTerminal, ocrFailureMessage, ocrStatusLabel, selectOriginalRun } from '../apps/web/src/utils/ocr-run-state.ts'

const run = (overrides) => ({
  id: 'run-1', originalFileId: 'file-a', inputVersion: 1, status: 'succeeded',
  createdAt: '2026-12-29T00:00:00.000Z', ...overrides,
})

test('同一原典・同一版の最新Runを選び、実行中があれば実行中を優先する', () => {
  const runs = [
    run({ id: 'old', createdAt: '2026-12-29T00:00:00.000Z' }),
    run({ id: 'other-file', originalFileId: 'file-b', status: 'running', createdAt: '2026-12-29T03:00:00.000Z' }),
    run({ id: 'other-version', inputVersion: 2, status: 'pending', createdAt: '2026-12-29T04:00:00.000Z' }),
    run({ id: 'failed-newer', status: 'failed', createdAt: '2026-12-29T02:00:00.000Z' }),
  ]
  assert.equal(selectOriginalRun(runs, 'file-a', 1)?.id, 'failed-newer')
  assert.equal(selectOriginalRun(runs, 'file-b', 1)?.id, 'other-file')
  assert.equal(selectOriginalRun(runs, 'file-b', 2), undefined)
  assert.equal(selectOriginalRun(runs, undefined, 1), undefined)
  const withPending = [...runs, run({ id: 'pending-newest', status: 'pending', createdAt: '2026-12-29T05:00:00.000Z' })]
  assert.equal(selectOriginalRun(withPending, 'file-a', 1)?.id, 'pending-newest')
  assert.equal(isOcrActive('pending'), true)
  assert.equal(isOcrActive('running'), true)
  assert.equal(isOcrActive('unknown'), false)
  assert.equal(isOcrTerminal('unknown'), true)
})

test('状態ラベルと失敗理由は安全な対応表からのみ生成する', () => {
  assert.equal(ocrStatusLabel('unknown'), '結果不明')
  assert.equal(ocrStatusLabel('cancelled'), '取消済み')
  assert.match(ocrFailureMessage('ocr_timeout'), /制限時間内/)
  assert.doesNotMatch(ocrFailureMessage('error: postgres://secret\nstack'), /secret|postgres/)
  assert.doesNotMatch(ocrFailureMessage(null), /null/)
})
