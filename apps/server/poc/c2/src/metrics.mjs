import fs from 'node:fs'
import { randomUUID } from 'node:crypto'

// Vitestの各forkプロセスからStage証跡用メトリクスを競合なく保存する（ファイルごと一意名）
export function recordMetric(key, value) {
  const dir = process.env.C2_METRICS_DIR
  if (!dir) return
  fs.mkdirSync(dir, { recursive: true })
  const safeKey = String(key).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60)
  fs.writeFileSync(`${dir}/${Date.now()}-${randomUUID().slice(0, 6)}-${safeKey}.json`, JSON.stringify({ key, value, at: new Date().toISOString() }), 'utf8')
}
