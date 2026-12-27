import { foreignKey, integer, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core'

const schema = pgSchema('siso_poc')
const time = (name: string) => timestamp(name, { withTimezone: true })

// AI-I の予算正本。予約と使用の分離で、実行中の他 Run との原子性を担保する。
export const aiBudget = schema.table('ai_poc_budget', {
  id: uuid().defaultRandom().primaryKey(),
  label: text().notNull(),
  limitCents: integer('limit_cents').notNull(),
  reservedCents: integer('reserved_cents').notNull().default(0),
  usedCents: integer('used_cents').notNull().default(0),
})

// AI-D の翻訳要求に相当する Run。status は pending / completed / held（保留）。
// inputVersion は Run 開始時に入力版を固定する（AI-G の具体版・入力版固定）。
export const aiRun = schema.table('ai_poc_run', {
  id: uuid().defaultRandom().primaryKey(),
  input: text().notNull(),
  inputVersion: integer('input_version').notNull().default(1),
  budgetId: uuid('budget_id').notNull(),
  status: text().notNull().default('pending'),
  result: text(),
}, (table) => [
  foreignKey({
    name: 'ai_poc_run_budget_fk',
    columns: [table.budgetId],
    foreignColumns: [aiBudget.id],
  }).onDelete('restrict'),
])

// AI-G の試行別来歴。送信のたびに seq を進め、結果と使用量・費用を記録する。
// result は送信成功時の成果本文。DB確定失敗後の再開で再送信を避けるために使う。
export const aiAttempt = schema.table('ai_poc_attempt', {
  id: uuid().defaultRandom().primaryKey(),
  runId: uuid('run_id').notNull(),
  seq: integer().notNull(),
  provider: text().notNull(),
  outcome: text().notNull(),
  usageUnits: integer('usage_units').notNull().default(0),
  costCents: integer('cost_cents').notNull().default(0),
  result: text(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (table) => [
  foreignKey({
    name: 'ai_poc_attempt_run_fk',
    columns: [table.runId],
    foreignColumns: [aiRun.id],
  }).onDelete('restrict'),
])

// AI-G6 の Run と Artifact の分離。成果は入力版ごとの連番で追記し、
// 再生成でも旧成果を上書きしない（AI-G の元成果物非上書き）。
export const aiArtifact = schema.table('ai_poc_artifact', {
  id: uuid().defaultRandom().primaryKey(),
  runId: uuid('run_id'),
  inputVersion: integer('input_version').notNull(),
  seq: integer().notNull(),
  body: text().notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (table) => [
  foreignKey({
    name: 'ai_poc_artifact_run_fk',
    columns: [table.runId],
    foreignColumns: [aiRun.id],
  }).onDelete('set null'),
])
