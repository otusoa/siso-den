import { bigint, boolean, foreignKey, integer, jsonb, pgSchema, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import { user } from '../auth/schema.ts'

// 製品スキーマ `siso`。PoC (`siso_poc`) とは分離する。
export const siso = pgSchema('siso')

export const sourceVisibility = siso.enum('source_visibility', ['member', 'researcher', 'owner'])

export const revisionMetadata = z.record(z.string(), z.unknown())

export const sources = siso.table('sources', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  title: text().notNull(),
  currentVersion: integer('current_version').notNull().default(1),
  visibility: sourceVisibility().notNull().default('researcher'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const sourceRevisions = siso.table('source_revisions', {
  sourceId: integer('source_id').notNull().references(() => sources.id, { onDelete: 'restrict' }),
  version: integer().notNull(),
  body: text().notNull(),
  metadata: jsonb().$type<z.infer<typeof revisionMetadata>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.sourceId, table.version] }),
])

export const originalFiles = siso.table('original_files', {
  id: uuid().primaryKey(),
  sourceId: integer('source_id').notNull().references(() => sources.id, { onDelete: 'restrict' }),
  version: integer().notNull(),
  filename: text().notNull(),
  size: bigint({ mode: 'number' }).notNull(),
  sha256: text().notNull(),
  mimeType: text('mime_type').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  // 同版への同一内容の重複登録を拒絶する（上書き拒絶・T05実績の昇格）
  unique('original_files_source_version_hash').on(table.sourceId, table.version, table.sha256),
])

export const citations = siso.table('citations', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  sourceId: integer('source_id').notNull(),
  version: integer().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({
    name: 'citations_revision_fk',
    columns: [table.sourceId, table.version],
    foreignColumns: [sourceRevisions.sourceId, sourceRevisions.version],
  }).onDelete('restrict'),
])

export const budgets = siso.table('budgets', {
  id: uuid().defaultRandom().primaryKey(),
  label: text().notNull(),
  limitCents: integer('limit_cents').notNull(),
  reservedCents: integer('reserved_cents').notNull().default(0),
  usedCents: integer('used_cents').notNull().default(0),
})

export const runStatus = ['pending', 'running', 'awaiting_review', 'succeeded', 'failed', 'unknown', 'cancelled'] as const
export const runKind = ['ocr', 'translate', 'terminology'] as const
export const artifactKind = ['ocr_raw', 'ocr_alto', 'ocr_revised', 'ocr_confirmed', 'translation', 'terminology'] as const

export const runs = siso.table('runs', {
  id: uuid().defaultRandom().primaryKey(),
  kind: text().notNull(),
  sourceId: integer('source_id').notNull().references(() => sources.id, { onDelete: 'restrict' }),
  inputVersion: integer('input_version').notNull(),
  // OCRの入力原典を版とともに固定する（詳細設計 §1.3）
  originalFileId: uuid('original_file_id').references(() => originalFiles.id, { onDelete: 'restrict' }),
  pageFrom: integer('page_from'),
  pageTo: integer('page_to'),
  status: text().notNull().default('pending'),
  budgetId: uuid('budget_id').references(() => budgets.id, { onDelete: 'restrict' }),
  result: text(),
  createdBy: text('created_by').notNull().references(() => user.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  finalizedAt: timestamp('finalized_at', { withTimezone: true }),
})

export const attempts = siso.table('attempts', {
  id: uuid().defaultRandom().primaryKey(),
  runId: uuid('run_id').notNull().references(() => runs.id, { onDelete: 'restrict' }),
  seq: integer().notNull(),
  provider: text().notNull(),
  outcome: text().notNull(),
  result: text(),
  usageUnits: integer('usage_units').notNull().default(0),
  costCents: integer('cost_cents').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('attempts_run_seq').on(table.runId, table.seq),
])

export const artifacts = siso.table('artifacts', {
  id: uuid().defaultRandom().primaryKey(),
  runId: uuid('run_id').references(() => runs.id, { onDelete: 'set null' }),
  sourceId: integer('source_id').notNull().references(() => sources.id, { onDelete: 'restrict' }),
  outputVersion: integer('output_version').notNull(),
  seq: integer().notNull(),
  kind: text().notNull(),
  body: jsonb().notNull(),
  adopted: boolean().notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  // 機能5: 人間校訂の来歴（機械生成Runの成果では origin・edited_by はNULL、parent_artifact_id も使わない）
  origin: text(),
  parentArtifactId: uuid('parent_artifact_id'),
  editedBy: text('edited_by').references(() => user.id, { onDelete: 'restrict' }),
}, (table) => [
  unique('artifacts_source_output_seq').on(table.sourceId, table.outputVersion, table.seq),
  foreignKey({
    name: 'artifacts_parent_artifact_fk',
    columns: [table.parentArtifactId],
    foreignColumns: [table.id],
  }).onDelete('restrict'),
])

// 校訂系列の現在地（1つの基礎 ocr_alto に対して系統を1本に限定するOCCの核）
export const editorialSeries = siso.table('editorial_series', {
  sourceArtifactId: uuid('source_artifact_id').primaryKey().references(() => artifacts.id, { onDelete: 'restrict' }),
  sourceId: integer('source_id').notNull().references(() => sources.id, { onDelete: 'restrict' }),
  currentArtifactId: uuid('current_artifact_id').references(() => artifacts.id, { onDelete: 'restrict' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

// 正式採用の履歴（artifact_id UNIQUE で二重採用をDB制約として拒否する）
export const artifactAdoptions = siso.table('artifact_adoptions', {
  id: uuid().defaultRandom().primaryKey(),
  artifactId: uuid('artifact_id').notNull().unique('artifact_adoptions_artifact_unique').references(() => artifacts.id, { onDelete: 'restrict' }),
  sourceId: integer('source_id').notNull().references(() => sources.id, { onDelete: 'restrict' }),
  version: integer().notNull(),
  createdBy: text('created_by').notNull().references(() => user.id, { onDelete: 'restrict' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({
    name: 'artifact_adoptions_revision_fk',
    columns: [table.sourceId, table.version],
    foreignColumns: [sourceRevisions.sourceId, sourceRevisions.version],
  }).onDelete('restrict'),
])
