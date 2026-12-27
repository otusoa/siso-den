import type { ArtifactDto } from '@siso-den/shared'
import type { artifacts } from '../db/schema'

type ArtifactRow = typeof artifacts.$inferSelect

export type ArtifactExtras = {
  headArtifactId?: string | null
  inputVersion?: number | null
  originalFileId?: string | null
  pageFrom?: number | null
  pageTo?: number | null
  engineVersion?: string | null
}

// DBの行から公開DTOを作る（edited_by などの内部IDは出力しない・AUTH-F）
export function toArtifactDto(row: ArtifactRow, viewerId: string, extras: ArtifactExtras = {}): ArtifactDto {
  const body = row.body as Record<string, unknown>
  const baseBody = typeof body.baseArtifactId === 'string' ? body.baseArtifactId : undefined
  const baseOriginal = typeof body.inputOriginalFileId === 'string' ? body.inputOriginalFileId : undefined
  const baseEngineVersion = typeof body.engineVersion === 'string' ? body.engineVersion : undefined
  return {
    id: row.id,
    runId: row.runId,
    sourceId: row.sourceId,
    outputVersion: row.outputVersion,
    seq: row.seq,
    kind: row.kind,
    body,
    adopted: row.adopted,
    createdAt: row.createdAt.toISOString(),
    origin: row.origin ?? null,
    parentArtifactId: row.parentArtifactId ?? null,
    baseArtifactId: baseBody,
    isOwn: row.editedBy !== null ? row.editedBy === viewerId : undefined,
    headArtifactId: extras.headArtifactId ?? null,
    originalFileId: extras.originalFileId ?? baseOriginal ?? null,
    pageFrom: extras.pageFrom ?? null,
    pageTo: extras.pageTo ?? null,
    inputVersion: extras.inputVersion ?? null,
    engineVersion: extras.engineVersion ?? baseEngineVersion ?? null,
  }
}
