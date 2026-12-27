import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

test('ブラウザ履歴と遅延した接続確認の取消', { timeout: 45000 }, async (t) => {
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
