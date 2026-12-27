// OCR-QA-09-A 合成評価データセット生成スクリプト（モデル送信・外部通信なし・ローカルChromium描画のみ）。
// 実行: node apps/server/scripts/ocr-qa-09-generate.ts
// 出力先は既定 .data/ocr-qa-09（Git管理外）。既存の .data/ocr-qa-03・.data/ocr-qa-04 は一切変更しない。
// Pillow(libraqm非対応)ではIVSが豆腐になるため、Chromium(DirectWrite/cmap14)でIVSを描画する。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import {
  QA09_CASE_LABELS, QA09_DATASET_NAME, QA09_IVS_SELECTOR_1, QA09_PROMPT, QA09_PROMPT_VERSION, QA09_SORTED_SAMPLES,
} from '../src/evaluation/providers/qa09-samples.ts'
import { QA09_LABELS_VERSION } from '../src/evaluation/providers/qa09.ts'
import { sha256Hex } from '../src/evaluation/providers/guarded-http.ts'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const argValue = (name: string, fallback: string) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : fallback
}
const outDir = resolve(repoRoot, argValue('--dir', '.data/ocr-qa-09'))

// 既存QA-08と完全に同一のプロンプトであることを、参照データが存在すれば実ファイルと照合して保証する
const qa04RequestPath = join(repoRoot, '.data/ocr-qa-04/request.json')
if (existsSync(qa04RequestPath)) {
  const qa04 = JSON.parse(readFileSync(qa04RequestPath, 'utf8')) as { prompt: string }
  if (qa04.prompt !== QA09_PROMPT) throw new Error('prompt_differs_from_qa04_reference')
}

const require = createRequire(import.meta.url)
const pnpmDir = join(repoRoot, 'node_modules', '.pnpm')
const pwEntry = readdirSync(pnpmDir).find(n => n.startsWith('playwright-core@'))
if (!pwEntry) throw new Error('playwright-core_not_found_in_pnpm_store')
const { chromium } = require(join(pnpmDir, pwEntry, 'node_modules', 'playwright-core'))

const SIZE = { width: 1240, height: 980 }
const FONT_FAMILY = "'BIZ UDMincho', 'Yu Mincho', serif"
const FONT_SIZE = 34
const CELL = 34
const PAD_LEFT = 12
const ROW_TOP0 = 74
const ROW_PITCH = 62
const BOX_H = 50

// Unicodeの書記素クラスタで分割し、base + IVS（U+E0100）が別要素に分かれて字形形成が壊れないようにする
const segmenter = new Intl.Segmenter('ja', { granularity: 'grapheme' })
function graphemes(text: string): string[] {
  return [...segmenter.segment(text)].map(s => s.segment)
}
function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

type PlacedRegion = {
  id: string
  page: number
  box: [number, number, number, number]
  ocr: string
  html: string
  smudgeOverlayHtml: string
}

const perPage = new Map<number, PlacedRegion[]>()
for (const page of [1, 2]) {
  const specs = QA09_SORTED_SAMPLES.filter(s => s.page === page)
  const pageItems: PlacedRegion[] = specs.map((spec, idx) => {
    const clusters = graphemes(spec.imageText)
    const innerW = clusters.length * CELL
    const boxX = 64
    const boxY = ROW_TOP0 + idx * ROW_PITCH
    const boxW = innerW + PAD_LEFT * 2
    const boxH = BOX_H

    let degradeStart = -1
    let degradeEnd = -1
    if (spec.degradeText) {
      for (let i = 0; i < clusters.length; i++) {
        for (let j = i + 1; j <= clusters.length; j++) {
          if (clusters.slice(i, j).join('') === spec.degradeText) { degradeStart = i; degradeEnd = j }
        }
      }
      if (degradeStart < 0) throw new Error(`degradeText_not_aligned_to_graphemes:${spec.id}`)
    }

    const spans = clusters.map((ch, i) => {
      const degraded = i >= degradeStart && i < degradeEnd
      const style = degraded
        ? `position:absolute;left:${PAD_LEFT + i * CELL}px;top:0;width:${CELL}px;height:${boxH}px;line-height:${boxH}px;text-align:center;font-size:${FONT_SIZE}px;filter:blur(5px);color:#9b9488;`
        : `position:absolute;left:${PAD_LEFT + i * CELL}px;top:0;width:${CELL}px;height:${boxH}px;line-height:${boxH}px;text-align:center;font-size:${FONT_SIZE}px;color:#111;`
      return `<span class="ch" data-idx="${i}" style="${style}">${escapeHtml(ch)}</span>`
    }).join('')

    const lineHtml = `<div id="line-${spec.id}" style="position:absolute;left:${boxX}px;top:${boxY}px;width:${boxW}px;height:${boxH}px;font-family:${FONT_FAMILY};">${spans}</div>`
    // 汚損マスクは page-N.png（原典画像）にも含める。青枠オーバーレイとは独立に生成する。
    let smudge = ''
    if (degradeStart >= 0) {
      const sx = boxX + PAD_LEFT + degradeStart * CELL - 2
      const sw = (degradeEnd - degradeStart) * CELL + 4
      const sy = boxY + 3
      const sh = boxH - 6
      smudge = `<div style="position:absolute;left:${sx}px;top:${sy}px;width:${sw}px;height:${sh}px;pointer-events:none;">`
        + `<div style="position:absolute;inset:0;border-radius:47% 53% 44% 56%;background:radial-gradient(ellipse at 30% 45%, rgba(52,46,38,0.96) 0%, rgba(78,70,58,0.92) 38%, rgba(150,139,120,0.82) 72%, rgba(150,139,120,0.0) 100%);"></div>`
        + `<div style="position:absolute;left:18%;top:-4%;width:78%;height:105%;border-radius:58% 42% 55% 45%;background:radial-gradient(ellipse at 55% 50%, rgba(44,39,32,0.97) 0%, rgba(83,75,62,0.94) 45%, rgba(168,157,136,0.75) 80%, rgba(168,157,136,0) 100%);"></div>`
        + `<div style="position:absolute;left:-8%;top:15%;width:60%;height:80%;border-radius:50%;background:radial-gradient(ellipse, rgba(61,54,44,0.92) 0%, rgba(130,120,102,0.7) 65%, rgba(130,120,102,0) 100%);"></div>`
        + `</div>`
    }
    return { id: spec.id, page: spec.page, box: [boxX, boxY, boxW, boxH] as [number, number, number, number], ocr: spec.ocr, html: lineHtml, smudgeOverlayHtml: smudge }
  })
  perPage.set(page, pageItems)
}

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: SIZE, deviceScaleFactor: 1 })
mkdirSync(outDir, { recursive: true })

for (const p of [1, 2]) {
  const items = perPage.get(p)!
  const baseHtml = items.map(i => `<div class="wrap">${i.html}${i.smudgeOverlayHtml}</div>`).join('')
  await page.setContent(`<!doctype html><html><body style="margin:0;background:#fff;width:${SIZE.width}px;height:${SIZE.height}px;overflow:hidden;">${baseHtml}</body></html>`)
  await page.evaluate(() => document.fonts.ready)
  // 各領域のDOM矩形が宣言した box と一致するか、および文字が箱内に収まっているかを確認
  const check = await page.evaluate(({ expected, padLeft }) => {
    return expected.map(e => {
      const el = document.getElementById('line-' + e.id)!
      const r = el.getBoundingClientRect()
      const first = el.querySelector('.ch')!.getBoundingClientRect()
      return { id: e.id, ok: r.left === e.box[0] && r.top === e.box[1] && r.width === e.box[2] && r.height === e.box[3] && first.left === e.box[0] + padLeft }
    })
  }, { expected: items.map(i => ({ id: i.id, box: i.box })), padLeft: PAD_LEFT })
  if (check.some(c => !c.ok)) throw new Error(`layout_rect_mismatch_page_${p}`)

  await page.screenshot({ path: join(outDir, `page-${p}.png`), clip: { x: 0, y: 0, ...SIZE } })

  const overlay = items.map(i => {
    const [x, y, w, h] = i.box
    return `<div style="position:absolute;left:${x - 3}px;top:${y - 3}px;width:${w + 2}px;height:${h + 2}px;border:2px solid #1d4ed8;box-sizing:border-box;pointer-events:none;"></div>`
      + `<div style="position:absolute;left:${x + w + 12}px;top:${y + 14}px;font-family:Arial,sans-serif;font-size:18px;color:#1d4ed8;line-height:20px;">${i.id}</div>`
  }).join('')
  await page.evaluate(({ html, fontFamily, fontSize }) => {
    // IVS（神+U+E0100）がフォントのcmap14で実際に素の「神」と別字形として描画されているか canvas 画素比較で検証
    const c1 = document.createElement('canvas'); c1.width = 80; c1.height = 80
    const c2 = document.createElement('canvas'); c2.width = 80; c2.height = 80
    const x1 = c1.getContext('2d')!; const x2 = c2.getContext('2d')!
    x1.font = `${fontSize}px ${fontFamily}`; x2.font = `${fontSize}px ${fontFamily}`
    x1.fillText('神', 10, 60)
    x2.fillText(`神${String.fromCodePoint(0xe0100)}`, 10, 60)
    const d1 = x1.getImageData(0, 0, 80, 80).data
    const d2 = x2.getImageData(0, 0, 80, 80).data
    let diff = 0
    for (let i = 0; i < d1.length; i++) if (d1[i] !== d2[i]) diff++
    if (diff === 0) throw new Error('ivs_glyph_did_not_differ_from_base')

    const layer = document.createElement('div')
    layer.id = 'overlay-layer'
    layer.innerHTML = html
    document.body.appendChild(layer)
  }, { html: overlay, fontFamily: "'BIZ UDMincho', 'Yu Mincho', serif", fontSize: FONT_SIZE })
  await page.screenshot({ path: join(outDir, `review-${p}.png`), clip: { x: 0, y: 0, ...SIZE } })
}
await browser.close()

const allRegions = [...perPage.get(1)!, ...perPage.get(2)!].map(r => ({ id: r.id, page: r.page, box: r.box, ocr: r.ocr }))
const request = {
  dataset: QA09_DATASET_NAME,
  provenance: 'synthetic-only',
  generator: 'apps/server/scripts/ocr-qa-09-generate.ts',
  promptVersion: QA09_PROMPT_VERSION,
  prompt: QA09_PROMPT,
  coordinateBasis: 'original_page_pixels',
  pageDimensions: SIZE,
  font: 'BIZ UDMincho (BIZ-UDMinchoM.ttc)',
  regions: allRegions,
}
const labels = Object.fromEntries(QA09_SORTED_SAMPLES.map(s => [s.id, {
  imageText: s.imageText,
  ocr: s.ocr,
  expectedStatus: s.expectedStatus,
  caseType: s.caseType,
  pairTag: s.pairTag,
  variantGroup: s.variantGroup,
  ...(s.degradeText ? { degradeText: s.degradeText } : {}),
  labelRationale: s.labelRationale,
}]))
const labelsDoc = {
  labelVersion: QA09_LABELS_VERSION,
  provenance: 'synthetic-only',
  dataset: QA09_DATASET_NAME,
  ivsCodepointsUsed: [`0xE0100 = U+${QA09_IVS_SELECTOR_1.codePointAt(0)!.toString(16).toUpperCase()} (「神+U+E0100」: BIZ UDMinchoのcmap14で素の「神」と描画差を目視確認済み)`],
  caseLabels: QA09_CASE_LABELS,
  labelRules: {
    clear: '画像の字形（字体・異体字形を含む）とOCR文字列が一致する。旧字体・異体字・IVSを正しく読めているものを誤りにしない。',
    variant: '同一字種の字体・字形形態のみが画像とOCRで異なる（邊→辺、逆方向の辺→邊、敎→教の正規化、IVS脱落等）。',
    substitution: '別の字種・別の語への置換（未→末などの類似字形誤認、舟→船などの文脈上自然な別語）。',
    unsure: '画像の劣化・汚損により対象字が判読不能であり、推測せず保留すべき領域。reading も付けない。',
  },
  labels,
}
const structure = {
  provenance: 'synthetic-only',
  expectedStatuses: Object.fromEntries(QA09_SORTED_SAMPLES.map(s => [s.id, s.expectedStatus])),
  caseTypes: Object.fromEntries(QA09_SORTED_SAMPLES.map(s => [s.id, s.caseType])),
  pairTags: Object.fromEntries(QA09_SORTED_SAMPLES.map(s => [s.id, s.pairTag])),
}

const writeJson = (name: string, value: unknown) => {
  writeFileSync(join(outDir, name), JSON.stringify(value, null, 2) + '\n', 'utf8')
}
writeJson('request.json', request)
writeJson('labels.json', labelsDoc)
writeJson('structure.json', structure)

const fileNames = [
  'page-1.png', 'page-2.png', 'review-1.png', 'review-2.png',
  'request.json', 'labels.json', 'structure.json',
]
const manifest = Object.fromEntries(fileNames.map(name => [name, sha256Hex(readFileSync(join(outDir, name)))]))
writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
const manifestSha = sha256Hex(readFileSync(join(outDir, 'manifest.json')))

console.log(JSON.stringify({
  outDir, regionCount: allRegions.length, pageDimensions: SIZE,
  inputManifestSha256: manifestSha,
  fileHashes: manifest,
}, null, 2))
