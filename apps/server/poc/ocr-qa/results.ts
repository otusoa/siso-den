import { z } from 'zod'

const point = z.number().int().nonnegative()
const rect = z.tuple([point, point, z.number().int().positive(), z.number().int().positive()])
export const regionSchema = z.strictObject({
  id: z.string().min(1),
  page: z.number().int().positive(),
  rect,
  lineId: z.string().min(1).optional(),
  text: z.string(),
  imageBase64: z.base64(),
})
const findingSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(['no_issue', 'issue', 'unreadable']),
  evidence: z.string().trim().min(1),
  rect: rect.optional(),
  reportedRect: rect.optional(),
  range: z.tuple([point, point]).optional(),
  issue: z.enum(['omission', 'substitution', 'insertion', 'annotation', 'layout']).optional(),
  candidates: z.array(z.string().min(1)).optional(),
})
const responseSchema = z.array(z.strictObject({
  regionId: z.string(),
  state: z.enum(['evaluated', 'not_run', 'invalid_response']),
  findings: z.array(findingSchema),
}))

export function readEvaluation(response: string, regions: z.infer<typeof regionSchema>[]) {
  const invalid = (regionId: string) => ({ regionId, state: 'invalid_response' as const, findings: [] })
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
    const valid = row.findings.length > 0 &&
      new Set(row.findings.map(item => item.id)).size === row.findings.length &&
      (!row.findings.some(item => item.kind === 'no_issue') || row.findings.length === 1) &&
      row.findings.every(item => {
        const validRange = !item.range || (region.lineId && item.range[0] < item.range[1] &&
          item.range[1] <= Array.from(region.text).length)
        const [x, y, width, height] = region.rect
        const [left, top, span, depth] = item.rect ?? region.rect
        return validRange && left >= x && top >= y && left + span <= x + width && top + depth <= y + height &&
          (item.kind === 'issue' ? !!item.issue && (!!region.lineId || item.issue === 'omission') :
            !item.issue && !item.candidates?.length)
      })
    return valid ? row : invalid(region.id)
  })
}
