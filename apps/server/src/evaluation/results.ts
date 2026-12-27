import { z } from 'zod'
import { rectSchema } from './manifest.ts'

const point = z.number().int().nonnegative()
export const findingSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(['no_issue', 'issue', 'unreadable']),
  evidence: z.string().trim().min(1),
  rect: rectSchema.optional(),
  reportedRect: rectSchema.optional(),
  range: z.tuple([point, point]).optional(),
  issue: z.enum(['omission', 'substitution', 'insertion', 'annotation', 'layout']).optional(),
  candidates: z.array(z.string().min(1)).optional(),
})
export type Finding = z.infer<typeof findingSchema>

const responseSchema = z.array(z.strictObject({
  regionId: z.string(),
  state: z.enum(['evaluated', 'not_run', 'invalid_response']),
  findings: z.array(findingSchema),
}))

export type EvaluationRegionResult = z.infer<typeof responseSchema>[number]
type RegionGeometry = { id: string; rect: [number, number, number, number]; lineId?: string; text: string }

// AIの応答を領域ごとの所見に正規化する。検証できた範囲内の rect だけを確定位置にし、外れた申告位置は reportedRect に分離する。
export function readEvaluation(response: string, regions: RegionGeometry[]): EvaluationRegionResult[] {
  const invalid = (regionId: string): EvaluationRegionResult => ({ regionId, state: 'invalid_response', findings: [] })
  let body: unknown
  try {
    body = JSON.parse(response)
  } catch {
    return regions.map(({ id }) => invalid(id))
  }
  const parsed = responseSchema.safeParse(body)
  if (!parsed.success || new Set(parsed.data.map(row => row.regionId)).size !== parsed.data.length ||
      parsed.data.some(row => !regions.some(region => region.id === row.regionId))) {
    return regions.map(({ id }) => invalid(id))
  }
  return regions.map(region => {
    const row = parsed.data.find(item => item.regionId === region.id)
    if (!row) return { regionId: region.id, state: 'not_run' as const, findings: [] }
    if (row.state !== 'evaluated') return row.findings.length === 0 ? row : invalid(region.id)
    const [x, y, width, height] = region.rect
    const insideRegion = (rect: [number, number, number, number]) => {
      const [left, top, span, depth] = rect
      return left >= x && top >= y && left + span <= x + width && top + depth <= y + height
    }
    // 対象領域の外にある rect は確定位置にせず reportedRect へ退避し、誤った確定座標を作らない。他の正常な所見は保持する。
    const findings = row.findings.map(item => {
      if (!item.rect || insideRegion(item.rect)) return item
      const { rect, ...rest } = item
      return { ...rest, reportedRect: item.reportedRect ?? rect }
    })
    const valid = findings.length > 0 &&
      new Set(findings.map(item => item.id)).size === findings.length &&
      (!findings.some(item => item.kind === 'no_issue') || findings.length === 1) &&
      findings.every(item => {
        const validRange = !item.range || (region.lineId && item.range[0] < item.range[1] &&
          item.range[1] <= Array.from(region.text).length)
        const rectOk = !item.rect || insideRegion(item.rect)
        return validRange && rectOk &&
          (item.kind === 'issue' ? !!item.issue && (!!region.lineId || item.issue === 'omission') :
            !item.issue && !item.candidates?.length)
      })
    return valid ? { ...row, findings } : invalid(region.id)
  })
}
