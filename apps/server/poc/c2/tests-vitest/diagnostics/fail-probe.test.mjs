import { it, expect } from 'vitest'

// 診断性測定専用の意図的失敗テスト（通常suiteのinclude対象外。別コマンドで明示実行して終了コード1とdiff表示を記録する）
it('diagnostic probe: 意図的な値の相違で差分表示を出す', () => {
  expect({ reasonCode: 'TRANSFER_PROHIBITED', nested: { allowed: false } }).toEqual({ reasonCode: 'UNSATISFIED_CONDITION', nested: { allowed: true } })
})
