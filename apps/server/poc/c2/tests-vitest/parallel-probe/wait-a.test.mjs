import { describe, it, expect } from 'vitest'

// 並列実行の実測用：各ファイル6回の200ms非同期待機（合計約1.2s/ファイル）
describe('parallel wait probe A', () => {
  for (let i = 0; i < 6; i++) {
    it(`非同期待機 ${i}`, async () => {
      await new Promise((r) => setTimeout(r, 200))
      expect(true).toBe(true)
    })
  }
})
