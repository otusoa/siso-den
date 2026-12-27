import { z } from 'zod'
import { rectSchema } from '../../src/evaluation/manifest.ts'

const point = z.number().int().nonnegative()
export const regionSchema = z.strictObject({
  id: z.string().min(1),
  page: z.number().int().positive(),
  rect: rectSchema,
  lineId: z.string().min(1).optional(),
  text: z.string(),
  imageBase64: z.base64(),
})

export { readEvaluation } from '../../src/evaluation/results.ts'
