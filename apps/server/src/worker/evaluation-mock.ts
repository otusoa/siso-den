import type { EvaluationMockBoundary } from './evaluation-task.ts'

// 製品Workerに組み込む既定のローカルモック。外部通信・課金は一切行わず、
// SISO_EVALUATION_MOCK_ENABLED=true の場合のみ送信を許可する。
export function createLocalEvaluationMock(): EvaluationMockBoundary {
  // 同一プロセス内の完了応答を transferId で保持し、成果確定前のWorker停止からの再開で再送せず復元できるようにする
  const completed = new Map<string, { usageUnits: number; result: string }>()
  return {
    id: 'local-evaluation-mock',
    version: 'v1',
    costCents: Number(process.env.SISO_EVALUATION_MOCK_COST_CENTS ?? 1),
    async maySend() {
      return process.env.SISO_EVALUATION_MOCK_ENABLED === 'true' ? 'local-mock-v1' : false
    },
    async call(payload, transferId) {
      const body = JSON.parse(payload) as { regions: { id: string }[] }
      const response = {
        usageUnits: body.regions.length,
        result: JSON.stringify(body.regions.map(region => ({
          regionId: region.id,
          state: 'evaluated',
          findings: [{ id: 'mock_no_issue', kind: 'no_issue', evidence: 'ローカルモックの評価応答' }],
        }))),
      }
      completed.set(transferId, response)
      return response
    },
    async reconcile(transferId) {
      const prior = completed.get(transferId)
      // プロセス再起動でメモリの履歴が消えた場合は外部送信先がない開発用モックのため lost とし、予約を返却する
      return prior ?? 'lost'
    },
  }
}
