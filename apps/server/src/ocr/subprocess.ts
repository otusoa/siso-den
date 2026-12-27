import { spawn } from 'node:child_process'

// QUEUE-09 PoC（apps/server/poc/jobs/ocr-subprocess.ts）の昇格。
// PoCがLinux専用だった点を拡張し、Windowsでも子孫プロセスを一括停止できるようにする。
type StopReason = 'cancelled' | 'timeout' | 'output_limit'
type Options = {
  cwd?: string
  signal?: AbortSignal
  timeoutMs: number
  graceMs: number
  maxOutputBytes: number
}

export type SubprocessResult = {
  status: 'succeeded' | 'failed' | StopReason
  bytes: number
  stdout: string
  stderr: string
}

export function runOcrSubprocess(command: string, args: string[], options: Options): Promise<SubprocessResult> {
  const { cwd, signal, timeoutMs, graceMs, maxOutputBytes } = options
  if (signal?.aborted) {
    return Promise.resolve({ status: 'cancelled', bytes: 0, stdout: '', stderr: '' })
  }
  const isWindows = process.platform === 'win32'

  return new Promise<SubprocessResult>((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      cwd,
      detached: !isWindows,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let bytes = 0
    let reason: StopReason | undefined
    let closed = false
    let finished = false
    let exitCode: number | null = null
    let failure: unknown
    let escalation: ReturnType<typeof setTimeout> | undefined
    let fallback: ReturnType<typeof setTimeout> | undefined

    function signalGroup(value: NodeJS.Signals) {
      if (!child.pid) return false
      try {
        process.kill(-child.pid, value)
        return true
      } catch {
        return false
      }
    }

    // Windowsでは taskkill の /T 指定でプロセスツリー全体を終了させる
    function killTree(sig: NodeJS.Signals = 'SIGKILL') {
      if (isWindows) {
        try {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
          killer.on('error', () => { try { child.kill('SIGKILL') } catch { /* 既に終了済み */ } })
        } catch {
          try { child.kill('SIGKILL') } catch { /* 既に終了済み */ }
        }
        return
      }
      signalGroup(sig)
    }

    function finish() {
      if (finished || !closed) return
      finished = true
      if (escalation) clearTimeout(escalation)
      if (fallback) clearTimeout(fallback)
      clearTimeout(deadline)
      signal?.removeEventListener('abort', cancel)
      if (failure && !reason) {
        reject(failure)
        return
      }
      const status = reason ?? (exitCode === 0 ? 'succeeded' : 'failed')
      resolve({
        status,
        bytes,
        stdout: status === 'succeeded' ? Buffer.concat(stdout).toString('utf8') : '',
        stderr: status === 'succeeded' ? Buffer.concat(stderr).toString('utf8') : '',
      })
    }

    function stop(value: StopReason) {
      if (reason || closed || finished) return
      reason = value
      // 中断・超過時の部分出力は成果として返さない
      stdout.length = 0
      stderr.length = 0
      killTree()
      escalation = setTimeout(() => {
        escalation = undefined
        killTree()
      }, graceMs)
      // 最後の保険（通常は子プロセスとパイプ保持者が消えた close イベントで先に解決する）
      fallback = setTimeout(() => {
        if (!closed) {
          try { child.kill('SIGKILL') } catch { /* 既に終了済み */ }
        }
      }, Math.max(graceMs * 10, 3000))
      fallback.unref?.()
    }

    function cancel() {
      stop('cancelled')
    }

    function capture(chunk: Buffer, destination: Buffer[]) {
      if (reason || finished) return
      if (bytes + chunk.length > maxOutputBytes) {
        stop('output_limit')
        return
      }
      bytes += chunk.length
      destination.push(chunk)
    }

    const deadline = setTimeout(() => stop('timeout'), timeoutMs)
    signal?.addEventListener('abort', cancel, { once: true })
    child.stdout.on('data', (chunk: Buffer) => capture(chunk, stdout))
    child.stderr.on('data', (chunk: Buffer) => capture(chunk, stderr))
    child.on('error', (error) => { failure ??= error })
    child.on('close', (code) => {
      exitCode = code
      closed = true
      finish()
    })
  })
}
