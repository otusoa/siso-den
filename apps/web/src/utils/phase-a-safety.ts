// Phase A の安全性判定（A-1系列混在防止・A-3モック誤認防止）を単体テスト可能な純粋関数として切り出す。
// 本文文字列やUnicodeコードポイントには一切触れない。

export const MOCK_EVALUATION_BANNER = 'モック評価（検証用・AIによる実評価ではありません）'
export const UNVERIFIED_EVALUATION_BANNER = '評価元を確認できません（安全のため候補転記はできません）'
export const MOCK_CANDIDATE_BLOCK_MESSAGE = 'モック評価由来の候補は校訂欄へ転記できません。'

function normalizeQueryValue(value: unknown): string {
  const raw = Array.isArray(value) ? value[0] : value
  return raw === undefined || raw === null ? '' : String(raw)
}

// route.query の id / artifact が変わったか（browserの戻る・進むでも同じ判定に使う）
export function routeSeriesChanged(
  next: { id?: unknown; artifact?: unknown },
  previous: { id?: unknown; artifact?: unknown },
): boolean {
  return normalizeQueryValue(next.id) !== normalizeQueryValue(previous.id)
    || normalizeQueryValue(next.artifact) !== normalizeQueryValue(previous.artifact)
}

// 変更前URLの復元には watch が受け取った oldSourceId / oldBaseId を渡すこと（sourceId.value 等は変更後の値になるため渡さない）
export function buildRouteSeriesQuery(sourceId: unknown, baseId: unknown): Record<string, string> {
  const id = normalizeQueryValue(sourceId)
  const artifact = normalizeQueryValue(baseId)
  const query: Record<string, string> = {}
  if (id) query.id = id
  if (artifact) query.artifact = artifact
  return query
}

// エディタに読み込まれている基礎ALTOと保存先の基礎ALTOが一致するときだけ保存先を返す。
// 両系列とも baseVersionId が null（head未作成）でも、別系列への初回保存をここで止める。
export function resolveRevisionSaveBase(input: {
  editorBaseArtifactId: string | null | undefined
  routeBaseArtifactId: string | null | undefined
}): { ok: true; targetBaseArtifactId: string } | { ok: false; reason: string } {
  const editorBase = input.editorBaseArtifactId ?? ''
  const routeBase = input.routeBaseArtifactId ?? ''
  if (!editorBase) {
    return { ok: false, reason: '校訂対象のOCR成果を読み込み中です。表示が完了してから保存してください。' }
  }
  if (editorBase !== routeBase) {
    return { ok: false, reason: 'URLの選択と校訂欄の系列が一致していないため、誤保存を防ぐ目的で保存を中止しました。' }
  }
  return { ok: true, targetBaseArtifactId: editorBase }
}

export type EvaluationOriginKind = 'mock' | 'unverified' | 'external'

export type EvaluationOrigin = {
  kind: EvaluationOriginKind
  isMock: boolean
  canTransferCandidates: boolean
  label: string
  candidateBlockReason: string
}

// 明示的なモック識別子（qa07-product-mock-v1、local-evaluation-mock@v1、名称にmockを含むもの）
export function isMockEvaluationSignal(value: string | null | undefined): boolean {
  if (!value) return false
  const normalized = value.trim().toLowerCase()
  if (!normalized) return false
  return normalized === 'qa07-product-mock-v1'
    || normalized.includes('mock')
    || normalized.startsWith('local-evaluation-')
}

// promptVersion と model（provider情報）の両方が非モックと確認できる場合だけ候補転記を許可する。
// どちらか欠けている・出所を確認できない場合は安全側に倒して unverified（転記不可）にする。
export function classifyEvaluationOrigin(input: {
  promptVersion?: string | null
  model?: string | null
}): EvaluationOrigin {
  const promptVersion = input.promptVersion?.trim() ?? ''
  const model = input.model?.trim() ?? ''
  if (isMockEvaluationSignal(promptVersion) || isMockEvaluationSignal(model)) {
    return {
      kind: 'mock',
      isMock: true,
      canTransferCandidates: false,
      label: MOCK_EVALUATION_BANNER,
      candidateBlockReason: MOCK_CANDIDATE_BLOCK_MESSAGE,
    }
  }
  if (promptVersion && model && !model.startsWith('local-')) {
    return {
      kind: 'external',
      isMock: false,
      canTransferCandidates: true,
      label: '',
      candidateBlockReason: '',
    }
  }
  return {
    kind: 'unverified',
    isMock: false,
    canTransferCandidates: false,
    label: UNVERIFIED_EVALUATION_BANNER,
    candidateBlockReason: UNVERIFIED_EVALUATION_BANNER,
  }
}
