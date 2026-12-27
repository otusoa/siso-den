import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runOcrSubprocess } from './subprocess.ts'

// Windows / Linux の両方で、子プロセスツリーの停止・出力上限・タイムアウトを確認する
const graceMs = 150
const baseOptions = { graceMs, timeoutMs: 20_000, maxOutputBytes: 64 * 1024 }

function exists(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ESRCH'
  }
}

test('正常終了した子プロセスの標準出力をUTF-8で返す', async () => {
  const result = await runOcrSubprocess(process.execPath, ['-e', 'process.stdout.write("完了")'], baseOptions)
  assert.equal(result.status, 'succeeded')
  assert.equal(result.stdout, '完了')
})

test('出力上限を超える子プロセスは停止し、部分出力を返さない', async () => {
  const result = await runOcrSubprocess(process.execPath, ['-e', 'process.stdout.write("a".repeat(100000))'], {
    ...baseOptions, maxOutputBytes: 3072,
  })
  assert.equal(result.status, 'output_limit')
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, '')
})

test('取消・タイムアウトで子と孫のプロセスツリーが消滅する', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'siso-subproc-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  // 親が起動直後に孫PIDをファイルへ書き、親自身も残存する合成スクリプト
  const script = join(dir, 'tree.mjs')
  await writeFile(script, [
    'import { spawn } from "node:child_process"',
    'import { writeFileSync } from "node:fs"',
    'const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true })',
    'writeFileSync(process.argv[2], String(grand.pid))',
    'setInterval(() => {}, 1000)',
  ].join('\n'))

  for (const mode of ['cancel', 'timeout']) {
    const pidFile = join(dir, `${mode}-grand.pid`)
    const controller = new AbortController()
    const pending = runOcrSubprocess(process.execPath, [script, pidFile], {
      ...baseOptions,
      timeoutMs: mode === 'timeout' ? 2500 : 20_000,
      signal: controller.signal,
    })
    if (mode === 'cancel') {
      // 孫プロセスが起動してPIDファイルを書いてから取消する
      for (let i = 0; i < 200 && !existsSync(pidFile); i++) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      assert.ok(existsSync(pidFile), '孫プロセスの起動確認に失敗しました')
      controller.abort()
    }
    const result = await pending
    assert.equal(result.status, mode === 'cancel' ? 'cancelled' : 'timeout')
    const grandPid = Number(await readFile(pidFile, 'utf8'))
    // OSの終了処理が完了してPIDが消えるまで最大2秒待って確認する
    for (let i = 0; i < 100 && exists(grandPid); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(exists(grandPid), false, `${mode} 後も孫プロセス ${grandPid} が残っている`)
  }
})
