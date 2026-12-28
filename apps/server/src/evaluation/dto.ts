import {
  evaluationArtifactDetailDtoSchema, publicEvaluationManifestSchema,
  type EvaluationArtifactDetailDto, type EvaluationReviewDto, type PublicEvaluationManifestDto,
} from '@siso-den/shared'
import { inputManifestSchema, toPublicManifest, type InputManifest } from './manifest.ts'
import type { readEvaluation } from './results.ts'

type EvaluationBody = {
  manifest: PublicEvaluationManifestDto
  coordinateBasis: string
  coverage: { targeted: number; evaluated: number; unreadable: number; notRun: number; invalid: number }
  regions: ReturnType<typeof readEvaluation>
}

export function publicManifestFromInternal(manifest: InputManifest): PublicEvaluationManifestDto {
  return publicEvaluationManifestSchema.parse(toPublicManifest(manifest))
}

// runs.result には実行中の内部Manifestか終了時の短い結果コードが入る。公開用に安全な形だけへ変換する。
export function publicManifestFromRunResult(result: string | null): PublicEvaluationManifestDto | null {
  if (!result || !result.startsWith('{')) return null
  try {
    const parsed = inputManifestSchema.safeParse(JSON.parse(result))
    return parsed.success ? publicManifestFromInternal(parsed.data) : null
  } catch {
    return null
  }
}

export function failureCodeFromRun(runStatus: string, result: string | null): string | null {
  if (runStatus !== 'failed' && runStatus !== 'unknown' && runStatus !== 'cancelled') return null
  if (result?.startsWith('{')) {
    try {
      result = JSON.parse(result)?.failureCode ?? null
    } catch {
      return null
    }
  }
  return result && /^[a-z_]{1,64}$/.test(result) ? result : null
}

export function ocrRunIdFromRunResult(result: string | null): string | undefined {
  try {
    const id: unknown = JSON.parse(result ?? 'null')?.ocrRunId
    return typeof id === 'string' ? id : undefined
  } catch {
    return undefined
  }
}

export function buildEvaluationArtifactDetail(input: {
  artifact: { id: string; runId: string | null; sourceId: number; outputVersion: number; seq: number; kind: string; createdAt: Date }
  body: unknown
  reviews: { id: string; body: unknown; editedBy: string | null; createdAt: Date }[]
  viewerId: string
}): EvaluationArtifactDetailDto {
  const body = input.body as EvaluationBody
  const regions = body.regions.map(region => {
    const manifestRegion = body.manifest.regions.find(item => item.id === region.regionId)
    const hasIssue = region.findings.some(item => item.kind === 'issue')
    const hasUnreadable = region.findings.some(item => item.kind === 'unreadable')
    return {
      ...region,
      partialIssue: hasIssue && hasUnreadable,
      page: manifestRegion?.page ?? 0,
    }
  })
  const flatFindings = regions.flatMap(region => region.findings.map(item => ({
    ...item,
    regionId: region.regionId,
    page: manifestRegionPage(body.manifest, region.regionId),
  })))
  const partialIssues = regions.filter(region => region.partialIssue).map(region => ({
    regionId: region.regionId,
    findings: flatFindings.filter(item => item.regionId === region.regionId),
  }))
  const reviews: EvaluationReviewDto[] = input.reviews.map(row => {
    const reviewBody = row.body as { regionId: string; findingId: string; judgment: 'confirmed' | 'held' | 'dismissed'; evidence: string }
    return {
      id: row.id,
      regionId: reviewBody.regionId,
      findingId: reviewBody.findingId,
      judgment: reviewBody.judgment,
      evidence: reviewBody.evidence,
      createdAt: row.createdAt.toISOString(),
      // 内部の編者IDではなく isOwn のみを公開する（AUTH-F）
      isOwn: row.editedBy === input.viewerId,
    }
  })
  const manifest = body.manifest
  return evaluationArtifactDetailDtoSchema.parse({
    artifact: {
      id: input.artifact.id,
      runId: input.artifact.runId,
      sourceId: input.artifact.sourceId,
      outputVersion: input.artifact.outputVersion,
      seq: input.artifact.seq,
      kind: input.artifact.kind,
      createdAt: input.artifact.createdAt.toISOString(),
    },
    lineage: {
      sourceId: input.artifact.sourceId,
      inputVersion: manifest.inputVersion,
      outputVersion: input.artifact.outputVersion,
      originalFileId: manifest.originalFileId,
      originalSha256: manifest.originalSha256,
      ocrRunId: manifest.ocrRunId,
      rawArtifactId: manifest.rawArtifactId,
      altoArtifactId: manifest.altoArtifactId,
      budgetId: manifest.budgetId,
    },
    manifest,
    coordinateBasis: body.coordinateBasis,
    coverage: body.coverage,
    regions: regions.map(({ page: _page, ...rest }) => rest),
    findings: flatFindings,
    unreadableFindings: flatFindings.filter(item => item.kind === 'unreadable'),
    partialIssues,
    reviews,
  })
}

function manifestRegionPage(manifest: PublicEvaluationManifestDto, regionId: string) {
  return manifest.regions.find(item => item.id === regionId)?.page ?? 1
}

// クエリ指定による関連情報の照合（別史料・別版・別OCR RunのIDを添えた参照は拒否する）
export function matchesRelatedQuery(
  query: { sourceId?: string; version?: string; ocrRunId?: string },
  actual: { sourceId: number; version: number; ocrRunId?: string },
): boolean {
  if (query.sourceId !== undefined && (!/^\d+$/.test(query.sourceId) || Number(query.sourceId) !== actual.sourceId)) return false
  if (query.version !== undefined && (!/^\d+$/.test(query.version) || Number(query.version) !== actual.version)) return false
  if (query.ocrRunId !== undefined && query.ocrRunId !== actual.ocrRunId) return false
  return true
}
