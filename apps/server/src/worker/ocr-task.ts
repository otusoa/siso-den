import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool, PoolClient } from 'pg'
import type { Task } from 'graphile-worker'
import { z } from 'zod'
import { canRequestOcr } from '../auth/auth.ts'
import type { OcrConfig } from '../ocr/config.ts'
import { executeOcr, OcrProcessingError, type OcrExecutionOutput } from '../ocr/engine.ts'
import { originalPath } from '../storage/originals.ts'

const payloadSchema = z.strictObject({ runId: z.uuid() })
const visibilityValues = ['member', 'researcher', 'owner'] as const
type Visibility = (typeof visibilityValues)[number]
type ActorRow = { id: string, role: string, stopped: boolean }
type OriginalRow = { id: string, filename: string, size: number, sha256: string, mime_type: string }

const insertAttemptSql = `
  insert into siso.attempts (id, run_id, seq, provider, outcome, result, usage_units)
  select gen_random_uuid(), $1, coalesce(max(seq), 0) + 1, 'ndlocr-lite', $2, $3, $4
  from siso.attempts where run_id = $1
`

function parseVisibility(value: unknown): Visibility | undefined {
  return visibilityValues.find((item) => item === value)
}

function actorFrom(row: ActorRow | undefined) {
  return row ? { id: row.id, role: row.role, stopped: row.stopped } : undefined
}

async function readRunStatus(pool: Pool, runId: string): Promise<string | undefined> {
  const { rows } = await pool.query<{ status: string }>('select status from siso.runs where id = $1', [runId])
  return rows[0]?.status
}

async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const result = await fn(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => {})
    // 例外メッセージに接続情報やSQLを載せない
    throw new Error('OCR database transaction failed')
  } finally {
    client.release()
  }
}

async function rejectRunningRun(client: PoolClient, runId: string, code: string) {
  await client.query(
    "update siso.runs set status = 'failed', result = $2, finalized_at = now() where id = $1 and status = 'running'",
    [runId, code],
  )
  await client.query(insertAttemptSql, [runId, 'failed', code, 0])
}

// 失敗・unknownの確定。取消済みなど既に終端の場合は上書きしない。
async function finalizeFailure(pool: Pool, runId: string, runStatus: 'failed' | 'unknown', code: string) {
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<{ status: string }>(
      'select status from siso.runs where id = $1 for update', [runId],
    )
    if (rows[0]?.status !== 'running') return false
    await client.query(
      'update siso.runs set status = $2, result = $3, finalized_at = now() where id = $1',
      [runId, runStatus, code],
    )
    await client.query(insertAttemptSql, [runId, runStatus === 'failed' ? 'failed' : 'unknown', code, 0])
    return true
  })
}

function buildArtifactBodies(output: OcrExecutionOutput, inputId: string, inputSha256: string) {
  const info = output.info
  const common = {
    engine: 'ndlocr-lite',
    engineVersion: info.engineVersion,
    device: output.device,
    modelSha256: Object.fromEntries(Object.entries(info.models).map(([key, value]) => [key, value.sha256])),
    inputOriginalFileId: inputId,
    inputSha256,
  }
  return {
    raw: {
      ...common,
      pages: output.pages.map((page) => ({ page: page.page, xml: page.rawXml, sha256: page.rawSha256 })),
    },
    alto: {
      ...common,
      format: 'alto-4.4',
      schemaVersion: '4.4',
      schemaSha256: { alto: info.altoXsdSha256, xlink: info.xlinkXsdSha256 },
      coordinateBasis: 'rendered_page_pixels',
      verticalDetection: 'line_aspect_ratio_heuristic',
      pages: output.pages.map((page) => ({
        page: page.page,
        xml: page.altoXml,
        sha256: page.altoSha256,
        width: page.width,
        height: page.height,
        vertical: page.vertical,
        baseDirection: page.vertical ? 'ttb' : null,
        lineCount: page.lineCount,
        text: page.text,
        renderScale: page.renderScale,
      })),
    },
  }
}

async function finalizeSuccess(pool: Pool, runId: string, output: OcrExecutionOutput) {
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<{
      status: string, source_id: number, input_version: number, created_by: string, original_file_id: string | null,
    }>(
      'select status, source_id, input_version, created_by, original_file_id from siso.runs where id = $1 for update',
      [runId],
    )
    const run = rows[0]
    if (run?.status !== 'running') return false

    // T06 completeRun 実績: 主体行を共有ロックして権限喪失と成果確定の競合を防ぐ
    const { rows: users } = await client.query<ActorRow>(
      'select id, role, stopped from siso.auth_user where id = $1 for share', [run.created_by],
    )
    const { rows: sources } = await client.query<{ visibility: string }>(
      'select visibility from siso.sources where id = $1', [run.source_id],
    )
    const visibility = parseVisibility(sources[0]?.visibility)
    if (!visibility || !canRequestOcr(actorFrom(users[0]), visibility)) {
      await client.query(
        "update siso.runs set status = 'failed', result = 'permission_revoked', finalized_at = now() where id = $1",
        [runId],
      )
      await client.query(insertAttemptSql, [runId, 'succeeded', 'permission_revoked', output.pages.length])
      return true
    }

    const { rows: inputRows } = await client.query<{ sha256: string }>(
      'select sha256 from siso.original_files where id = $1', [run.original_file_id],
    )
    const inputSha256 = inputRows[0]?.sha256
    if (!inputSha256) {
      await client.query(
        "update siso.runs set status = 'failed', result = 'input_original_missing', finalized_at = now() where id = $1",
        [runId],
      )
      await client.query(insertAttemptSql, [runId, 'failed', 'input_original_missing', 0])
      return true
    }
    const bodies = buildArtifactBodies(output, run.original_file_id!, inputSha256)

    // 版別通番: 入力版単位のトランザクションアドバイザリロックで同版への並行確定を直列化する
    //（sources への UPDATE 権限を必要としない）
    await client.query(
      'select pg_advisory_xact_lock(73901, hashtext($1::text))',
      [`${run.source_id}:${run.input_version}`],
    )
    const { rows: seqRows } = await client.query<{ base: string | number }>(
      'select coalesce(max(seq), 0) + 1 as base from siso.artifacts where source_id = $1 and output_version = $2',
      [run.source_id, run.input_version],
    )
    const base = Number(seqRows[0]?.base ?? 1)
    await client.query(
      `insert into siso.artifacts (id, run_id, source_id, output_version, seq, kind, body, adopted)
       values (gen_random_uuid(), $1, $2, $3, $4, 'ocr_raw', $5::jsonb, false),
              (gen_random_uuid(), $1, $2, $3, $6, 'ocr_alto', $7::jsonb, false)`,
      [runId, run.source_id, run.input_version, base, JSON.stringify(bodies.raw), base + 1, JSON.stringify(bodies.alto)],
    )
    await client.query(insertAttemptSql, [runId, 'succeeded', null, output.pages.length])
    await client.query(
      "update siso.runs set status = 'succeeded', result = null, finalized_at = now() where id = $1",
      [runId],
    )
    return true
  })
}

export function createOcrTask(options: { pool: Pool, storageRoot: string, config: OcrConfig }): Task {
  const { pool, storageRoot, config } = options

  return async (rawPayload, helpers) => {
    const parsed = payloadSchema.safeParse(rawPayload)
    if (!parsed.success) {
      helpers.logger.warn('OCRタスクのペイロードが不正です')
      return
    }
    const { runId } = parsed.data

    // 1. 開始時の状態遷移と実行時再評価（外部処理中にDBトランザクションを保持しない: JOB-05）
    const prepared = await withTransaction(pool, async (tx) => {
      const { rows } = await tx.query<{
        source_id: number, input_version: number, original_file_id: string | null,
        page_from: number | null, page_to: number | null, created_by: string,
      }>(
        `update siso.runs set status = 'running'
         where id = $1 and kind = 'ocr' and status in ('pending', 'running')
         returning source_id, input_version, original_file_id, page_from, page_to, created_by`,
        [runId],
      )
      const claimed = rows[0]
      if (!claimed) return undefined

      const { rows: users } = await tx.query<ActorRow>(
        'select id, role, stopped from siso.auth_user where id = $1', [claimed.created_by],
      )
      const { rows: srcs } = await tx.query<{ visibility: string }>(
        'select visibility from siso.sources where id = $1', [claimed.source_id],
      )
      const visibility = parseVisibility(srcs[0]?.visibility)
      if (!visibility || !canRequestOcr(actorFrom(users[0]), visibility)) {
        await rejectRunningRun(tx, runId, 'permission_denied')
        return undefined
      }

      let original: OriginalRow | undefined
      if (claimed.original_file_id) {
        const { rows: originals } = await tx.query<OriginalRow>(
          'select id, filename, size, sha256, mime_type from siso.original_files where id = $1 and source_id = $2 and version = $3',
          [claimed.original_file_id, claimed.source_id, claimed.input_version],
        )
        original = originals[0]
      }
      if (!claimed.original_file_id || !original) {
        await rejectRunningRun(tx, runId, 'input_original_missing')
        return undefined
      }
      return {
        pageFrom: claimed.page_from,
        pageTo: claimed.page_to,
        originalId: claimed.original_file_id,
        filename: original.filename,
        size: original.size,
        sha256: original.sha256,
        mimeType: original.mime_type,
      }
    })
    if (!prepared) return

    // 2. 子プロセスの実行と取消監視（利用者取消はDBの cancelled 状態を監視して abortSignal へ伝える）
    const workDir = await mkdtemp(join(tmpdir(), 'siso-ocr-'))
    const cancelController = new AbortController()
    const timer = setInterval(() => {
      readRunStatus(pool, runId).then((status) => {
        if (status === 'cancelled') cancelController.abort()
      }).catch(() => { /* 一時的なDB読取失敗は次の間隔で再試行 */ })
    }, 1000)
    timer.unref?.()
    const signals = helpers.abortSignal
      ? AbortSignal.any([helpers.abortSignal, cancelController.signal])
      : cancelController.signal

    try {
      let output: OcrExecutionOutput
      try {
        output = await executeOcr(
          {
            id: prepared.originalId,
            filePath: originalPath(storageRoot, prepared.originalId),
            mimeType: prepared.mimeType,
            filename: prepared.filename,
            sha256: prepared.sha256,
            size: prepared.size,
          },
          { from: prepared.pageFrom, to: prepared.pageTo },
          workDir,
          config,
          signals,
          async (processedPages, totalPages) => {
            // 進捗の書き込み失敗で本実行を落とさない。cancelled になったRunの進捗は更新しない。
            await pool.query(
              "update siso.runs set progress_current = $2, progress_total = $3 where id = $1 and status = 'running'",
              [runId, processedPages, totalPages],
            ).catch(() => {})
          },
        )
      } catch (error) {
        const currentStatus = await readRunStatus(pool, runId).catch(() => undefined)
        if (currentStatus === 'cancelled' || cancelController.signal.aborted) {
          await pool.query(insertAttemptSql, [runId, 'unknown', 'cancelled', 0]).catch(() => {})
          return
        }
        if (helpers.abortSignal?.aborted) {
          await pool.query(insertAttemptSql, [runId, 'unknown', 'worker_shutdown', 0]).catch(() => {})
          throw new Error('ocr_worker_shutdown')
        }
        if (error instanceof OcrProcessingError) {
          await finalizeFailure(pool, runId, error.outcome, error.code)
          return
        }
        await finalizeFailure(pool, runId, 'failed', 'ocr_internal_error')
        return
      }

      const currentStatus = await readRunStatus(pool, runId).catch(() => undefined)
      if (currentStatus === 'cancelled') return
      if (helpers.abortSignal?.aborted) throw new Error('ocr_worker_shutdown')

      // 3. 成功時のみ成果2件（生出力・ALTO）と Run succeeded を同一トランザクションで確定
      await finalizeSuccess(pool, runId, output)
    } finally {
      clearInterval(timer)
      await rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}
