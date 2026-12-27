import { foreignKey, integer, jsonb, pgSchema, primaryKey, text, uuid } from 'drizzle-orm/pg-core'
import { z } from 'zod'

export const revisionMetadata = z.object({ language: z.literal('ja') })
const poc = pgSchema('siso_poc')

export const recoveryRuns = poc.table('recovery_runs', {
  id: uuid().defaultRandom().primaryKey(),
  attempt: integer().notNull().default(0),
  result: text(),
})

export const sourceVisibility = poc.enum('source_visibility', ['member', 'researcher', 'owner'])

export const sources = poc.table('sources', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  currentVersion: integer('current_version').notNull().default(1),
  visibility: sourceVisibility().notNull().default('researcher'),
})

export const originalFiles = poc.table('original_files', {
  id: uuid().primaryKey(),
  sourceId: integer('source_id').notNull().references(() => sources.id, { onDelete: 'restrict' }),
  size: integer().notNull(),
  sha256: text().notNull(),
})

export const revisions = poc.table('revisions', {
  sourceId: integer('source_id').notNull().references(() => sources.id, { onDelete: 'restrict' }),
  version: integer().notNull(),
  body: text().notNull(),
  metadata: jsonb().$type<z.infer<typeof revisionMetadata>>().notNull(),
}, (table) => [
  primaryKey({ columns: [table.sourceId, table.version] }),
])

export const citations = poc.table('citations', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  sourceId: integer('source_id').notNull(),
  version: integer().notNull(),
}, (table) => [
  foreignKey({
    name: 'citations_revision_fk',
    columns: [table.sourceId, table.version],
    foreignColumns: [revisions.sourceId, revisions.version],
  }).onDelete('restrict'),
])
