import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

async function openBrowser(t) {
  const socket = createServer()
  await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve))
  const { port } = socket.address()
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()))
  const origin = `http://127.0.0.1:${port}`
  const server = spawn(process.execPath, ['.output/server/index.mjs'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOST: '127.0.0.1', PORT: String(port) },
    stdio: 'ignore',
  })
  const exited = new Promise((resolve, reject) => server.once('exit', resolve).once('error', reject))
  t.after(async () => { server.kill(); await exited })
  let ready = false
  for (let tries = 0; tries < 40 && server.exitCode === null; tries++) {
    try { ready = (await fetch(origin, { signal: AbortSignal.timeout(500) })).ok } catch {}
    if (ready) break
    await delay(100)
  }
  assert.ok(ready)

  const browser = await chromium.launch({ channel: 'msedge' })
  t.after(() => browser.close())
  const page = await browser.newPage()
  return { page, origin }
}

test('ブラウザ履歴と遅延した接続確認の取消', { timeout: 45000 }, async (t) => {
  const { page, origin } = await openBrowser(t)
  await page.goto(origin)
  await page.getByRole('link', { name: 'API 接続確認' }).click()
  await page.waitForURL('**/poc/health')
  await page.getByRole('status').filter({ hasText: 'API に接続できました。' }).waitFor()
  await page.goBack()
  await page.getByRole('heading', { name: '思想往来' }).waitFor()
  await page.goForward()
  await page.getByRole('heading', { name: 'API 接続確認' }).waitFor()

  let acknowledge
  const requested = new Promise((resolve) => { acknowledge = resolve })
  await page.route('**/api/health', async (route) => {
    acknowledge()
    await delay(2000)
    await route.fulfill({ json: { status: 'ok' } }).catch(() => {})
  })
  await page.reload()
  await requested
  const failed = page.waitForEvent('requestfailed', (request) => request.url().endsWith('/api/health'))
  await page.getByRole('button', { name: '取り消す' }).click()
  await page.getByRole('status').filter({ hasText: '接続確認を取り消しました。' }).waitFor()
  assert.match((await failed).failure().errorText, /abort/i)
})

test('未認証の史料閲覧をログインへ転送し、認証後に版を復元する', { timeout: 45000 }, async (t) => {
  const { page, origin } = await openBrowser(t)
  const target = '/sources?id=7&version=2'
  let authenticated = false
  let expired = false
  await page.route('**/api/sources', (route) => {
    if (!authenticated) return route.fulfill({ status: 401, json: {} })
    return route.fulfill({ json: { sources: [{
      id: 7, title: '合成史料', visibility: 'member', currentVersion: 3, createdAt: '2026-12-27', updatedAt: '2026-12-27',
    }] } })
  })
  await page.route('**/api/sources/7/revisions/*', (route) => expired
    ? route.fulfill({ status: 401, json: {} })
    : route.fulfill({ json: { sourceId: 7, version: 2, body: '第2版の本文', metadata: {}, createdAt: '2026-12-27' } }))
  await page.route('**/api/auth/sign-in/username', (route) => {
    authenticated = true
    expired = false
    return route.fulfill({ json: {} })
  })
  await page.route('**/api/auth/sign-out', (route) => {
    authenticated = false
    return route.fulfill({ json: { success: true } })
  })

  async function signIn() {
    await page.getByRole('heading', { name: 'ログイン' }).waitFor()
    await page.getByLabel('ユーザー名').fill('fixture')
    await page.getByLabel('パスワード').fill('synthetic-password')
    await page.getByRole('button', { name: 'ログイン', exact: true }).click()
  }

  await page.goto(origin + target)
  await page.waitForURL((url) => url.pathname === '/login')
  assert.equal(new URL(page.url()).searchParams.get('returnTo'), target)
  await signIn()
  await page.waitForURL(origin + target)
  await page.getByText('第2版の本文').waitFor()

  expired = true
  await page.reload()
  await page.waitForURL((url) => url.pathname === '/login')
  assert.equal(new URL(page.url()).searchParams.get('returnTo'), target)
  assert.equal(await page.getByText('第2版の本文').count(), 0)
  await signIn()
  await page.getByRole('button', { name: 'ログアウト' }).click()
  await page.waitForURL(origin + '/login')

  await page.goto(origin + '/login?returnTo=%2F%2Fexample.invalid%2Foutside')
  await signIn()
  await page.waitForURL(origin + '/sources')
})
