// OCR実行状態の表示判定（Runを正本とし、Artifactの有無だけから実行状態を推測しない純粋関数）
import type { RunStatus } from '@siso-den/shared'

export type OcrRunStateLike = {
  id: string
  originalFileId: string | null
  inputVersion: number
  status: string
  createdAt: string
}

export function isOcrActive(status: string): boolean {
  return status === 'pending' || status === 'running'
}

export function isOcrTerminal(status: RunStatus | string): boolean {
  return ['succeeded', 'failed', 'unknown', 'cancelled'].includes(status)
}

// 選択中の原典・版に対応するRunを返す。実行中（pending/running）を優先し、なければ最新の1件を返す。
// 別の原典・別の版のRunは含めない（原典切替時に状態が混ざらないようにする）。
export function selectOriginalRun<T extends OcrRunStateLike>(
  runs: readonly T[],
  originalFileId: string | undefined,
  inputVersion: number | undefined,
): T | undefined {
  if (!originalFileId || inputVersion === undefined) return undefined
  const matched = runs
    .filter((run) => run.originalFileId === originalFileId && run.inputVersion === inputVersion)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  return matched.find((run) => isOcrActive(run.status)) ?? matched[0]
}

export function ocrStatusLabel(status: string): string {
  switch (status) {
    case 'pending': return '実行待ち'
    case 'running': return '実行中'
    case 'succeeded': return 'OCR完了（成果確定済み）'
    case 'failed': return '失敗'
    case 'unknown': return '結果不明'
    case 'cancelled': return '取消済み'
    case 'awaiting_review': return '確認待ち'
    default: return '状態確認中'
  }
}

// 公開DTOの機械判読コードだけを安全な説明へ対応づける（内部エラー文字列・スタックトレースは表示しない）
export function ocrFailureMessage(code: string | null | undefined): string {
  switch (code) {
    case 'permission_denied':
    case 'permission_revoked':
      return '実行時の権限確認で許可されなくなったため、OCRが中断されました。'
    case 'input_original_missing':
      return '入力の原典ファイルが見つからないため、OCRを実行できませんでした。'
    case 'original_hash_mismatch':
      return '原典ファイルの内容が登録時と一致しないため、OCRを中断しました。'
    case 'invalid_page_range':
      return '指定されたページ範囲が原典の範囲外です。'
    case 'unsupported_original_type':
      return 'PDFまたは画像以外の原典はOCRできません。'
    case 'ocr_timeout':
      return 'OCR処理が制限時間内に完了しませんでした。'
    case 'ocr_engine_failed':
    case 'pdf_read_failed':
      return 'OCRエンジンでの原典の読み取りに失敗しました。'
    case 'ocr_internal_error':
      return 'OCR処理中に内部エラーが発生しました。'
    default:
      return 'OCR処理が失敗しました。詳しい内部情報は表示されません。'
  }
}
