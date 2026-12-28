import type { RunDto } from '@siso-den/shared'
import type { runs } from '../db/schema'

type RunRow = typeof runs.$inferSelect

export function toRunDto(row: RunRow): RunDto {
  return {
    id: row.id,
    kind: row.kind,
    sourceId: row.sourceId,
    inputVersion: row.inputVersion,
    originalFileId: row.originalFileId ?? null,
    pageFrom: row.pageFrom ?? null,
    pageTo: row.pageTo ?? null,
    status: row.status as RunDto['status'],
    progressCurrent: row.progressCurrent ?? null,
    progressTotal: row.progressTotal ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    finalizedAt: row.finalizedAt ? row.finalizedAt.toISOString() : null,
  }
}

export const jsonResponse = (body: unknown, status = 200) => Response.json(body, {
  status,
  headers: { 'cache-control': 'no-store' },
})
