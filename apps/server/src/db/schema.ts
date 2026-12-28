import { bigint, boolean, check, foreignKey, index, integer, jsonb, pgSchema, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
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
  uncertainCents: integer('uncertain_cents').notNull().default(0),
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
  // OCRの実処理済みページ数と対象ページ数（未計測のRunではNULL。進捗の推定値は入れない）
  progressCurrent: integer('progress_current'),
  progressTotal: integer('progress_total'),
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

// ---- Phase C2 外部送信安全基盤（C2-S9-01〜07 決定に基づく追加のみのスキーマ） ----
// 残高の正本は budgets（used_cents / reserved_cents / uncertain_cents / limit_cents）。独立の予算残高表は作らない。

// 権利ルールの不変版。source_id を基本単位とし、artifact_id 指定時のみ特定Artifactへの追加制限を表す。
export const rightsRuleRevisions = siso.table('rights_rule_revisions', {
  id: uuid().defaultRandom().primaryKey(),
  sourceId: integer('source_id').notNull().references(() => sources.id, { onDelete: 'restrict' }),
  artifactId: uuid('artifact_id').references(() => artifacts.id, { onDelete: 'restrict' }),
  revisionNo: integer('revision_no').notNull(),
  rules: jsonb().notNull(),
  evidence: jsonb().notNull(),
  contentSha256: text('content_sha256').notNull(),
  createdBy: text('created_by').notNull().references(() => user.id, { onDelete: 'restrict' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  // artifact_id IS NULL の史料共通版でも同版重複を許さない（PostgreSQL 17の NULLS NOT DISTINCT）
  unique('rights_rule_revisions_uniq').on(table.sourceId, table.artifactId, table.revisionNo).nullsNotDistinct(),
])

// 既存の parent_artifact_id・run_id・original_file_id で表せる由来は重複させず、追加の多対多入力由来のみを保持する。
export const artifactInputRelations = siso.table('artifact_input_relations', {
  childArtifactId: uuid('child_artifact_id').notNull().references(() => artifacts.id, { onDelete: 'restrict' }),
  parentArtifactId: uuid('parent_artifact_id').notNull().references(() => artifacts.id, { onDelete: 'restrict' }),
  relation: text().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.childArtifactId, table.parentArtifactId, table.relation] }),
  check('artifact_input_no_self', sql`${table.childArtifactId} <> ${table.parentArtifactId}`),
  index('artifact_input_relations_parent_idx').on(table.parentArtifactId),
])

// Provider Profile の不変版。APIキー等の秘密は保存せず、secretRef（環境変数名の参照文字列）のみを body に含める。
export const providerProfileRevisions = siso.table('provider_profile_revisions', {
  id: uuid().defaultRandom().primaryKey(),
  profileKey: text('profile_key').notNull(),
  revisionNo: integer('revision_no').notNull(),
  body: jsonb().notNull(),
  contentSha256: text('content_sha256').notNull(),
  createdBy: text('created_by').notNull().references(() => user.id, { onDelete: 'restrict' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('provider_profile_revisions_uniq').on(table.profileKey, table.revisionNo),
])

// 不変Preview本体とConsent消費状態を統合した表（C2-PoC-05 B案 / S9-03）。
// 直接UPDATE・DELETEはアプリロールからREVOKEし、consume_preview()（SECURITY DEFINER）経由でのみ消費する。
export const evaluationPreviews = siso.table('evaluation_previews', {
  id: uuid().defaultRandom().primaryKey(),
  requestedBy: text('requested_by').notNull().references(() => user.id, { onDelete: 'restrict' }),
  previewDigest: text('preview_digest').notNull().unique('evaluation_previews_digest_unique'),
  payloadDigest: text('payload_digest').notNull(),
  immutable: jsonb().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  consentedAt: timestamp('consented_at', { withTimezone: true }),
  consentedBy: text('consented_by').references(() => user.id, { onDelete: 'restrict' }),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  consumedBy: text('consumed_by').references(() => user.id, { onDelete: 'restrict' }),
  consumedRunId: uuid('consumed_run_id').references(() => runs.id, { onDelete: 'restrict' }),
  idempotencyKey: text('idempotency_key').unique('evaluation_previews_idempotency_unique'),
}, (table) => [
  uniqueIndex('evaluation_previews_consumed_run_uniq').on(table.consumedRunId).where(sql`${table.consumedRunId} is not null`),
])

// Run作成前の拒否も含む判定の最小追記記録（Event Storeではない）。
export const transferDecisions = siso.table('transfer_decisions', {
  id: uuid().defaultRandom().primaryKey(),
  previewId: uuid('preview_id').references(() => evaluationPreviews.id, { onDelete: 'restrict' }),
  runId: uuid('run_id').references(() => runs.id, { onDelete: 'restrict' }),
  attemptId: uuid('attempt_id').references(() => attempts.id, { onDelete: 'restrict' }),
  stage: text().notNull(),
  allowed: boolean().notNull(),
  reasonCodes: jsonb('reason_codes').notNull(),
  policyVersion: text('policy_version').notNull(),
  contextSha256: text('context_sha256'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

// Attemptの通信5状態×費用4状態の遷移を残す追記専用履歴（現状値の正本は siso.attempts）。
export const attemptTransferEvents = siso.table('attempt_transfer_events', {
  id: uuid().defaultRandom().primaryKey(),
  attemptId: uuid('attempt_id').notNull().references(() => attempts.id, { onDelete: 'restrict' }),
  eventSeq: integer('event_seq').notNull(),
  commState: text('comm_state').notNull(),
  costState: text('cost_state').notNull(),
  meta: jsonb().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('attempt_transfer_events_uniq').on(table.attemptId, table.eventSeq),
  check('attempt_transfer_events_comm_state', sql`${table.commState} in ('denied','failed_before_dispatch','dispatch_started','response_received','unknown')`),
  check('attempt_transfer_events_cost_state', sql`${table.costState} in ('reserved','uncertain','settled','released')`),
])

// 予約・返却・精算の現在状態行（CAS対象）。残高カウンタ自体は siso.budgets を更新する。
export const budgetReservations = siso.table('budget_reservations', {
  id: uuid().defaultRandom().primaryKey(),
  runId: uuid('run_id').notNull().unique('budget_reservations_run_unique').references(() => runs.id, { onDelete: 'restrict' }),
  attemptId: uuid('attempt_id').references(() => attempts.id, { onDelete: 'restrict' }),
  budgetId: uuid('budget_id').notNull().references(() => budgets.id, { onDelete: 'restrict' }),
  reservedCents: integer('reserved_cents').notNull(),
  chargedCents: integer('charged_cents'),
  state: text().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check('budget_reservations_state_check', sql`${table.state} in ('reserved','released','settled','uncertain')`),
])

// 予算操作の追記のみの台帳履歴。idempotency_key UNIQUE で二重加算をDB制約でも防ぐ。
export const budgetLedgerEntries = siso.table('budget_ledger_entries', {
  id: uuid().defaultRandom().primaryKey(),
  idempotencyKey: text('idempotency_key').notNull().unique('budget_ledger_entries_idempotency_unique'),
  reservationId: uuid('reservation_id').references(() => budgetReservations.id, { onDelete: 'restrict' }),
  budgetId: uuid('budget_id').references(() => budgets.id, { onDelete: 'restrict' }),
  kind: text().notNull(),
  reservedDelta: integer('reserved_delta').notNull().default(0),
  spentDelta: integer('spent_delta').notNull().default(0),
  uncertainDelta: integer('uncertain_delta').notNull().default(0),
  meta: jsonb().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check('budget_ledger_entries_kind_check', sql`${table.kind} in ('reserve','release','settle','uncertain','adjust')`),
])
