import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { QA10_PROMPT_NOTE, QA10_PROMPT_VERSION, buildQa10Prompt } from './qa10-prompt.ts'
import { JSON_ARRAY_FORMAT_NOTE, parseQaResponseWithZod } from './comparison.ts'
import { loadQa09Dataset, buildQa09CallInput } from './qa09.ts'
import { fileURLToPath } from 'node:url'

test('QA-10の指示は分類、補完抑止とIVSの分離を明示する', () => {
  assert.equal(QA10_PROMPT_VERSION, 'ocr-qa-image-v2+qa10-v1+json-array-v1')
  for (const term of ['clear:', 'variant:', 'substitution:', 'unsure:', '新字体から旧字体', '画像にない文字', 'readingを省略', '正規化せず保持', '画像から推測してreadingに付けない']) {
    assert.ok(QA10_PROMPT_NOTE.includes(term), term)
  }
})

test('固定QA-09入力のB条件はプロンプトだけ変わり正解を含まない', () => {
  const dataset = loadQa09Dataset(fileURLToPath(new URL('../../../../../.data/ocr-qa-09', import.meta.url)))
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
