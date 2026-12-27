import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { computeQa10Metrics } from './qa10-metrics.ts'
import type { Qa09LabelEntry } from './qa09.ts'

test('IVSを主集計から除き分類揺れと読みの不一致を分ける', () => {
  const label = (caseType: number, expectedStatus: string, imageText: string, ocr: string) => ({ caseType, expectedStatus, imageText, ocr }) as Qa09LabelEntry
  const labels = { a: label(4, 'variant', '眞実', '真実'), b: label(5, 'substitution', '未', '末'), c: label(7, 'unsure', '', ''), d: label(8, 'variant', '神', '神') }
  const metrics = computeQa10Metrics([
    { id: 'a', status: 'substitution', evidence: '差', reading: '眞實' },
    { id: 'b', status: 'substitution', evidence: '差', reading: '未' },
    { id: 'c', status: 'unsure', evidence: '不明' },
    { id: 'd', status: 'clear', evidence: '一致' },
  ], labels)
  assert.deepEqual(metrics.variantExact, { numerator: 0, denominator: 1, rate: 0 })
  assert.equal(metrics.variantFlagged.numerator, 1)
  assert.equal(metrics.readingExact.numerator, 1)
  assert.equal(metrics.readingExact.denominator, 2)
  assert.equal(metrics.ivsExcludedCount, 1)
  assert.equal(metrics.degradedUnsureWithoutReading.numerator, 1)
})
