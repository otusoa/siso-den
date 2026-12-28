import { describe, it, expect } from 'vitest'

describe('parallel wait probe B', () => {
  for (let i = 0; i < 6; i++) {
    it(`非同期待機 ${i}`, async () => {
      await new Promise((r) => setTimeout(r, 200))
      expect(true).toBe(true)
    })
  }
})
