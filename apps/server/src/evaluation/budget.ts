import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../auth/auth.ts'
import { budgets } from '../db/schema.ts'

// C1評価専用の予算行を既存 siso.budgets.label で識別するための固定ラベル。
// 新規テーブル・カラム・マイグレーションは追加せず、QA-08の台帳行（qa08:budget:...）やOCR用予算行と区別する。
export const C1_EVALUATION_BUDGET_LABEL = 'c1:evaluation:budget'

// SISO_C1_EVALUATION_BUDGET_ID のUUIDとC1専用ラベルの両方が一致する行だけを返す。
// 未設定・UUID不正・行なし・別用途のラベル（管理者の誤UUID設定を含む）はすべて null を返し、呼び出し側でFail-Closedにする。
export async function findC1EvaluationBudgetId(
  db: Database,
  rawId: string | undefined,
): Promise<string | null> {
  const parsed = z.uuid().safeParse(rawId)
  if (!parsed.success) return null
  const [row] = await db.select({ id: budgets.id }).from(budgets)
    .where(and(eq(budgets.id, parsed.data), eq(budgets.label, C1_EVALUATION_BUDGET_LABEL)))
  return row?.id ?? null
}
