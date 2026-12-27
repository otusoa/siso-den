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
export const aiRun = schema.table('ai_poc_run', {
  id: uuid().defaultRandom().primaryKey(),
  input: text().notNull(),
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
export const aiAttempt = schema.table('ai_poc_attempt', {
  id: uuid().defaultRandom().primaryKey(),
  runId: uuid('run_id').notNull(),
  seq: integer().notNull(),
  provider: text().notNull(),
  outcome: text().notNull(),
  usageUnits: integer('usage_units').notNull().default(0),
  costCents: integer('cost_cents').notNull().default(0),
  createdAt: time('created_at').notNull().defaultNow(),
}, (table) => [
  foreignKey({
    name: 'ai_poc_attempt_run_fk',
    columns: [table.runId],
    foreignColumns: [aiRun.id],
  }).onDelete('restrict'),
])
