import { spawn } from 'node:child_process'

type StopReason = 'cancelled' | 'timeout' | 'output_limit'
type Options = {
  signal?: AbortSignal
  timeoutMs: number
  graceMs: number
  maxOutputBytes: number
}

export function runOcrSubprocess(command: string, args: string[], options: Options) {
  if (process.platform !== 'linux') throw new Error('このPoCはLinux専用です')
  const { signal, timeoutMs, graceMs, maxOutputBytes } = options
  if (signal?.aborted) return Promise.resolve({ status: 'cancelled' as const, bytes: 0, stdout: '', stderr: '', escalated: false })

  return new Promise<{
    status: 'succeeded' | 'failed' | StopReason
    bytes: number
    stdout: string
    stderr: string
    escalated: boolean
  }>((resolve, reject) => {
    const child = spawn(command, args, { shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let bytes = 0
    let reason: StopReason | undefined
    let closed = false
    let exitCode: number | null = null
    let failure: unknown
    let escalation: ReturnType<typeof setTimeout> | undefined
    let escalated = false

    function signalGroup(value: NodeJS.Signals) {
      if (!child.pid) return false
      try {
        process.kill(-child.pid, value)
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failure ??= error
        return false
      }
    }

    function finish() {
      if (!closed || escalation) return
      clearTimeout(deadline)
      signal?.removeEventListener('abort', cancel)
      if (failure) {
        reject(failure)
        return
      }
      const status = reason ?? (exitCode === 0 ? 'succeeded' : 'failed')
      resolve({
        status,
        bytes,
        stdout: status === 'succeeded' ? Buffer.concat(stdout).toString('utf8') : '',
        stderr: status === 'succeeded' ? Buffer.concat(stderr).toString('utf8') : '',
        escalated,
      })
    }

    function stop(value: StopReason) {
      if (reason || closed) return
      reason = value
      stdout.length = 0
      stderr.length = 0
      if (!signalGroup('SIGTERM')) return
      // 親のclose後も、同じプロセスグループでTERMを無視した子孫を停止する。
      escalation = setTimeout(() => {
        escalated = signalGroup('SIGKILL')
        escalation = undefined
        finish()
      }, graceMs)
    }

    function cancel() {
      stop('cancelled')
    }

    function capture(chunk: Buffer, destination: Buffer[]) {
      if (reason) return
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
