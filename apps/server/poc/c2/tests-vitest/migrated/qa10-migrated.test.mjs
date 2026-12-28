import { test } from 'vitest'
import { strict as assert } from 'node:assert'
import { computeQa10Metrics } from '../../../../src/evaluation/providers/qa10-metrics.ts'
import { QA10_PROMPT_NOTE, QA10_PROMPT_VERSION, buildQa10Prompt } from '../../../../src/evaluation/providers/qa10-prompt.ts'
import { JSON_ARRAY_FORMAT_NOTE, parseQaResponseWithZod } from '../../../../src/evaluation/providers/comparison.ts'
import { loadQa09Dataset, buildQa09CallInput } from '../../../../src/evaluation/providers/qa09.ts'
import { fileURLToPath } from 'node:url'

// 既存 qa10-metrics.test.ts / qa10-prompt.test.ts の4ケースを、入力・assertion・失敗条件を一切変えずにVitestへ移した比較用ファイル
test('IVSを主集計から除き分類揺れと読みの不一致を分ける', () => {
  const label = (caseType, expectedStatus, imageText, ocr) => ({ caseType, expectedStatus, imageText, ocr })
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

test('QA-10の指示は分類、補完抑止とIVSの分離を明示する', () => {
  assert.equal(QA10_PROMPT_VERSION, 'ocr-qa-image-v2+qa10-v1+json-array-v1')
  for (const term of ['clear:', 'variant:', 'substitution:', 'unsure:', '新字体から旧字体', '画像にない文字', 'readingを省略', '正規化せず保持', '画像から推測してreadingに付けない']) {
    assert.ok(QA10_PROMPT_NOTE.includes(term), term)
  }
})

test('固定QA-09入力のB条件はプロンプトだけ変わり正解を含まない', () => {
  const dataset = loadQa09Dataset(fileURLToPath(new URL('../../../../../../.data/ocr-qa-09', import.meta.url)))
  const a = buildQa09CallInput(dataset, 240000)
  const b = { ...a, prompt: buildQa10Prompt(dataset.prompt, JSON_ARRAY_FORMAT_NOTE) }
  assert.notEqual(a.prompt, b.prompt)
  assert.equal(a.ocrText, b.ocrText)
  assert.deepEqual(a.images, b.images)
  for (const key of ['expectedStatus', 'imageText', 'labelRationale', 'caseType']) assert.equal(b.ocrText.includes(key), false)
})

test('旧指示と出力形式を保持し、clearとunsureのreadingは禁止される', () => {
  const prompt = buildQa10Prompt('旧プロンプト', JSON_ARRAY_FORMAT_NOTE)
  assert.ok(prompt.startsWith('旧プロンプト'))
  assert.ok(prompt.endsWith(JSON_ARRAY_FORMAT_NOTE))
  for (const status of ['clear', 'unsure']) {
    const result = parseQaResponseWithZod(JSON.stringify([{ id: 'P1-1', status, evidence: '根拠', reading: '候補' }]), ['P1-1'])
    assert.equal(result.ok, false)
  }
})
