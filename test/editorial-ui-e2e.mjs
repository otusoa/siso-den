// 機能5のブラウザE2E（Playwright + Microsoft Edge）。
// 前提: Nitro開発サーバーが http://127.0.0.1:5173 で稼働していること。ローカルの合成史料（既存のOCR成果がある史料）を使う。
// 実行（リポジトリ直下）: node --env-file=.env test/editorial-ui-e2e.mjs
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../apps/web/package.json', import.meta.url))
const { chromium } = require('playwright-core')

const base = process.env.SISO_TEST_BASE_URL ?? 'http://127.0.0.1:5173'
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const results = []
const pass = (msg) => { results.push(msg); console.log('✔', msg) }

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  // API経由でログインし、コンテキストのCookieを共有する（資格情報は表示しない）
  const loginRes = await context.request.post(`${base}/api/auth/sign-in/username`, {
    data: { username: process.env.SISO_INITIAL_OWNER_USERNAME, password: process.env.SISO_INITIAL_OWNER_PASSWORD },
    headers: { origin: base },
  })
  assert.equal(loginRes.status(), 200, `login status: ${loginRes.status()}`)

  const page = await context.newPage()
  // 既存のPDF原典を持つ史料（/sources の一覧から選ばなくてもクエリで直接指定できる）
  await page.goto(`${base}/sources`)
  await page.waitForSelector('.source-list a')
  const hrefs = await page.locator('.source-list a').evaluateAll((els) => els.map((e) => e.getAttribute('href')))
  let reviewHref = ''
  for (const href of hrefs) {
    if (!href) continue
    const idMatch = /id=(\d+)/.exec(href)
    if (!idMatch) continue
    const res = await context.request.get(`${base}/api/sources/${idMatch[1]}/artifacts?kind=ocr_alto`)
    if (!res.ok()) continue
    const json = await res.json()
    if (!json.artifacts?.length) continue
    await page.goto(`${base}${href}`)
    const reviewLink = page.getByRole('link', { name: 'OCR結果の確認・校訂' })
    const appeared = await reviewLink.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true).catch(() => false)
    if (appeared) {
      reviewHref = (await reviewLink.getAttribute('href')) ?? ''
      break
    }
  }
  assert.ok(reviewHref, 'OCR成果を持つ編集権限の史料に校訂画面の入口リンクが表示されること')
  await page.getByRole('link', { name: 'OCR結果の確認・校訂' }).click()
  await page.waitForSelector('#edit-heading')
  assert.ok(page.url().includes('/ocr-review'))
  pass('既存の読書画面からの導線で校訂画面を開ける（サイドバー追加なし）')

  // 原典画像の切替と表示
  await page.getByRole('button', { name: '原典画像', exact: true }).click()
  const img = page.locator('img.original-image')
  await img.waitFor({ state: 'visible' })
  await page.waitForFunction(() => {
    const el = document.querySelector('img.original-image')
    return el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0
  }, undefined, { timeout: 60_000 })
  pass('左ペインの「原典画像」でサーバー描画された原典PNGが表示される')

  // 比較表示
  await page.getByRole('button', { name: 'OCR成果を切り替える・比較する' }).click()
  const boxes = page.locator('.compare-check input')
  await boxes.nth(0).check()
  await boxes.nth(1).check()
  await page.getByRole('button', { name: '選んだ2件を比較' }).click()
  await page.locator('.compare-area').waitFor({ state: 'visible' })
  pass('複数の成果を選んで比較表示できる')

  // 校訂の編集と保存（UIから）
  await page.getByRole('button', { name: 'OCRの基礎結果' }).click()
  const editMark = `時は神社の春（UI校訂 ${Date.now()}）\n２行目も保持する`
  await page.locator('.ocr-editor-content .ProseMirror').fill(editMark)
  await page.locator('[data-testid="save-button"]').click()
  await page.waitForFunction(() => {
    const el = document.querySelector('.right-pane .save-status')
    const btn = document.querySelector('[data-testid="save-button"]')
    return el && el.textContent?.includes('保存済み') && btn?.textContent?.trim() === '保存する'
  }, undefined, { timeout: 30_000 })
  assert.ok((await page.locator('.status-text').textContent())?.includes('保存済みの状態です'))
  assert.ok(await page.locator('#adopt-target').inputValue(), '採用対象の選択肢に値が選択されていること')
  pass('画面上で校訂を編集して保存すると「保存済み」表示になる')

  await page.screenshot({ path: '.data/feature5-desktop.png', fullPage: false })

  // 正式採用（確認パネルを経る）
  await page.locator('[data-testid="adopt-open-button"]').click()
  await page.locator('[data-testid="adopt-confirm-button"]').waitFor({ state: 'visible' })
  await page.locator('[data-testid="adopt-confirm-button"]').click()
  await page.waitForFunction(() => {
    const nodes = [...document.querySelectorAll('[role="status"]')]
    return nodes.some((n) => n.textContent?.includes('採用済み'))
  }, undefined, { timeout: 30_000 })
  pass('採用確認パネルから正式採用し「採用済み」表示になる')

  // 原文閲覧画面に戻って新版の本文が表示されるか
  await page.getByRole('link', { name: '← 原文閲覧に戻る' }).click()
  await page.waitForSelector('.original-text')
  const readerText = await page.locator('.original-text').textContent()
  assert.equal(readerText, editMark, '通常の原文閲覧画面に採用した本文が表示されること')
  pass('原文閲覧画面で正式採用された新版の本文が読める')

  const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  assert.equal(desktopOverflow, false, 'デスクトップ幅で横スクロールが出ていないこと')

  // スマートフォン幅（390px）でのレイアウト・直アクセス
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`${base}/ocr-review?id=${reviewHref.match(/id=(\d+)/)?.[1]}`)
  await page.locator('#artifacts-heading').waitFor({ state: 'visible' })
  const mobileOverflowBefore = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  assert.equal(mobileOverflowBefore, false, 'スマートフォン幅で横スクロールが出ていないこと')
  await page.getByRole('button', { name: '原典画像', exact: true }).click()
  await page.locator('img.original-image').waitFor({ state: 'visible' })
  await page.screenshot({ path: '.data/feature5-mobile.png', fullPage: true })
  const mobileOverflowImage = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  assert.equal(mobileOverflowImage, false, '原典画像を出してもスマートフォンで横スクロールが出ていないこと')
  pass('スマートフォン幅（390px）でもURL直アクセス・原典画像・編集欄が横スクロールなしで使える')

  // 未認証での保護
  const anon = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const anonPage = await anon.newPage()
  await anonPage.goto(`${base}/ocr-review?id=4`)
  await anonPage.waitForURL(/\/login/, { timeout: 20_000 })
  assert.ok(anonPage.url().includes('returnTo='))
  pass('未認証で校訂画面に直アクセスするとログイン画面へ遷移する')

  console.log(JSON.stringify({ ok: true, passed: results.length }))
} finally {
  await browser.close()
}
