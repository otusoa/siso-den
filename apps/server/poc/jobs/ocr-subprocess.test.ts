import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { runOcrSubprocess } from './ocr-subprocess.ts'

const options = { timeoutMs: 2500, graceMs: 150, maxOutputBytes: 3072 }
const childCode = [
  'import os, pathlib, signal, sys, time',
  'signal.signal(signal.SIGTERM, signal.SIG_IGN)',
  'pathlib.Path(sys.argv[1]).write_text(f"{os.getppid()} {os.getpid()}")',
  'time.sleep(30)',
].join('\n')
const parentCode = [
  'import subprocess, sys',
  'subprocess.Popen([sys.executable, "-c", sys.argv[1], sys.argv[2]]).wait()',
].join('\n')

async function readPids(path: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const value = (await readFile(path, 'utf8')).trim()
      if (/^[1-9]\d* [1-9]\d*$/.test(value)) return value.split(' ').map(Number)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await delay(20)
  }
  throw new Error('Python子孫プロセスが起動しませんでした')
}

async function assertStopped(pids: number[]) {
  for (const pid of pids) {
    for (let attempt = 0; ; attempt++) {
      try {
        process.kill(pid, 0)
      } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH')
        break
      }
      assert.ok(attempt < 50, 'Pythonプロセスが停止後も残っています')
      await delay(20)
    }
  }
}

describe('QUEUE-09 Linux Python子プロセス', { skip: process.platform !== 'linux', timeout: 10000 }, () => {
  test('UTF-8の標準出力と標準エラーを上限内で返す', async () => {
    const result = await runOcrSubprocess('python3', ['-c', 'import sys; print("本文"); print("診断", file=sys.stderr)'], options)
    assert.equal(result.status, 'succeeded')
    assert.equal(result.stdout, '本文\n')
    assert.equal(result.stderr, '診断\n')
    assert.equal(result.bytes, Buffer.byteLength(result.stdout + result.stderr))
  })

  test('標準出力と標準エラーの合計が上限を超えると実行を止める', async () => {
    const result = await runOcrSubprocess('python3', [
      '-c', 'import os,time; os.write(1,b"a"*2048); os.write(2,b"b"*2048); time.sleep(30)',
    ], options)
    assert.equal(result.status, 'output_limit')
    assert.ok(result.bytes <= options.maxOutputBytes)
    assert.equal(result.stdout + result.stderr, '')
  })

  test('起動前の取消でプロセスを開始しない', async () => {
    const result = await runOcrSubprocess('存在しない実行ファイル', [], { ...options, signal: AbortSignal.abort() })
    assert.equal(result.status, 'cancelled')
  })

  for (const reason of ['cancelled', 'timeout'] as const) {
    test(`${reason} 後にSIGTERMを無視するPython子孫も停止する`, async (t) => {
      const directory = await mkdtemp(join(tmpdir(), 'siso-queue-09-'))
      t.after(() => rm(directory, { recursive: true, force: true }))
      const readyPath = join(directory, 'ready')
      const controller = new AbortController()
      const started = performance.now()
      const task = runOcrSubprocess('python3', ['-c', parentCode, childCode, readyPath], {
        ...options, signal: controller.signal,
      })
      const pids = await readPids(readyPath)
      if (reason === 'cancelled') controller.abort()
      const result = await task
      assert.equal(result.status, reason)
      assert.equal(result.escalated, true)
      await assertStopped(pids)
      t.diagnostic(`実行開始から子孫の消滅確認まで ${Math.round(performance.now() - started)}ms`)
    })
  }
})
