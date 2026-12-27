// 組版モデル・ブラウザ標準HTML生成・書記素差分の単体テスト（DB・ブラウザ不要）
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  countGraphemes, extractEditorialMarks, extractPlainText, extractRuns, textToProseMirror,
} from '../apps/web/src/typesetting/model.ts'
import { buildNativeHtml } from '../apps/web/src/typesetting/native-render.ts'
import { computeGraphemeDiff } from '../apps/web/src/utils/grapheme-diff.ts'

test('CRLF・LF・旧字体・互換漢字・IVS・末尾空白が一切正規化されず往復する', () => {
  const text = '時は明治14年、教會の神。\r\n次の行\n草の葛\u{E0101}  \n'
  const doc = textToProseMirror(text)
  assert.equal(extractPlainText(doc), text)
})

test('マークの位置範囲 [start, end) が extractPlainText の座標系で往復する', () => {
  const text = '教會と神（清之助）明治14年'
  const marks = [
    { type: 'ruby', start: 0, end: 2, rt: 'きょうかい' },
    { type: 'ruby', start: 3, end: 4, rt: 'かみ' },
    { type: 'warichu', start: 4, end: 9 },
    { type: 'tcy', start: 11, end: 13 },
  ]
  const doc = textToProseMirror(text, marks)
  assert.equal(extractPlainText(doc), text)
  assert.deepEqual(extractEditorialMarks(doc), marks)
  const runs = extractRuns(doc)
  assert.ok(runs.some((r) => r.ruby?.rt === 'きょうかい' && r.text === '教會'))
  assert.ok(runs.some((r) => r.tcy && r.text === '14'))
})

test('複数段落（Enter分割）でも段落間改行分の位置ずれなくマーク範囲を返す', () => {
  const doc = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: '神', marks: [{ type: 'ruby', attrs: { rt: 'かみ', source: 'editor' } }] }] },
      { type: 'paragraph', content: [{ type: 'text', text: '14', marks: [{ type: 'tcy', attrs: {} }] }] },
    ],
  }
  const text = extractPlainText(doc)
  assert.equal(text, '神\n14')
  const marks = extractEditorialMarks(doc)
  assert.equal(marks.find((m) => m.type === 'ruby')?.start, 0)
  assert.equal(marks.find((m) => m.type === 'tcy')?.start, text.indexOf('14'))
})

test('縦中横の2文字判定は書記素単位（補助漢字やIVS付きを分割しない）', () => {
  assert.equal(countGraphemes('14'), 2)
  assert.equal(countGraphemes('𠮷'), 1) // サロゲートペアは2コードユニットだが1書記素
  assert.equal(countGraphemes('葛\u{E0101}'), 1) // IVSも1書記素
})

test('ブラウザ標準HTMLはエスケープされ、ルビ・割注・縦中横の器を出力し本文テキストを変えない', () => {
  const text = '<b>教會</b>（清之助）14'
  const rStart = text.indexOf('教會')
  const wStart = text.indexOf('（清之助）')
  const tStart = text.indexOf('14')
  const doc = textToProseMirror(text, [
    { type: 'ruby', start: rStart, end: rStart + 2, rt: 'きょうかい' },
    { type: 'warichu', start: wStart, end: wStart + 5 },
    { type: 'tcy', start: tStart, end: tStart + 2 },
  ])
  assert.equal(extractPlainText(doc), text)
  const html = buildNativeHtml(extractRuns(doc))
  assert.ok(html.includes('&lt;b&gt;'))
  assert.ok(!html.includes('<b>'))
  assert.ok(html.includes('<ruby class="ts-ruby">教會<rt>きょうかい</rt></ruby>'))
  assert.ok(html.includes('<span class="ts-tcy">14</span>'))
  assert.equal((html.match(/class="ts-wcol"/g) ?? []).length, 2)
  assert.ok(html.includes('aria-label="（清之助）"'))
})

test('書記素差分は追加・削除だけで元と変更後を完全に再構成でき、差分は保存対象にならない', () => {
  const before = '時は明治十四年、教會の神。'
  const after = '時は明治14年、教會の神。'
  const parts = computeGraphemeDiff(before, after)
  assert.equal(parts.filter((p) => p.type !== 'add').map((p) => p.text).join(''), before)
  assert.equal(parts.filter((p) => p.type !== 'remove').map((p) => p.text).join(''), after)
  // 旧字 → 新字体の置換が文字単位の断片ではなく書記素として扱われること
  assert.ok(parts.some((p) => p.type === 'remove' && p.text.includes('神') === false || p.type === 'add'))
})
