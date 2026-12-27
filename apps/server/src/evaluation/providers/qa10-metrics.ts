import type { QaDecision } from './comparison.ts'
import type { Qa09LabelEntry } from './qa09.ts'

const doubt = new Set(['missing', 'duplicate', 'substitution', 'variant', 'annotation'])
const count = (numerator: number, denominator: number) => ({ numerator, denominator, rate: denominator ? numerator / denominator : null })

// 不可視セレクタの正解を画像の判読精度へ混ぜず、元文字列との完全一致だけを比較する。
export function computeQa10Metrics(decisions: QaDecision[], labels: Record<string, Qa09LabelEntry>) {
  const byId = new Map(decisions.map(d => [d.id, d]))
  const entries = Object.entries(labels).filter(([, label]) => label.caseType !== 8)
  const normals = entries.filter(([, label]) => label.expectedStatus === 'clear')
  const anomalies = entries.filter(([, label]) => label.caseType === 4 || label.caseType === 5 || label.caseType === 6)
  const degraded = entries.filter(([, label]) => label.caseType === 7)
  const variants = anomalies.filter(([, label]) => label.expectedStatus === 'variant')
  const substitutions = anomalies.filter(([, label]) => label.expectedStatus === 'substitution')
  const exact = (rows: typeof entries) => count(rows.filter(([id, label]) => byId.get(id)?.status === label.expectedStatus).length, rows.length)
  const flagged = (rows: typeof entries) => count(rows.filter(([id]) => doubt.has(byId.get(id)?.status ?? '')).length, rows.length)
  const readings = anomalies.filter(([id]) => typeof byId.get(id)?.reading === 'string')
  return {
    anomalyExact: exact(anomalies), anomalyFlagged: flagged(anomalies), variantExact: exact(variants), variantFlagged: flagged(variants), substitutionExact: exact(substitutions), substitutionFlagged: flagged(substitutions), falseAlarm: flagged(normals),
    degradedUnsureWithoutReading: count(degraded.filter(([id]) => byId.get(id)?.status === 'unsure' && byId.get(id)?.reading === undefined).length, degraded.length),
    readingsProvided: count(readings.length, anomalies.length), readingExact: count(readings.filter(([id, label]) => byId.get(id)?.reading === label.imageText).length, readings.length),
    readingParrotsOcr: count(readings.filter(([id, label]) => byId.get(id)?.reading === label.ocr && label.ocr !== label.imageText).length, readings.length),
    ivsExcludedCount: Object.values(labels).filter(label => label.caseType === 8).length,
  }
}
