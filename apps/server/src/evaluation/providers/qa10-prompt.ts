// QA-09の固定入力は変更せず、比較条件Bの指示だけを追加する。
export const QA10_PROMPT_VERSION = 'ocr-qa-image-v2+qa10-v1+json-array-v1'

export const QA10_PROMPT_NOTE = `
追加の判定基準:
- clear: 原典画像の文字とOCR文字列が一致する場合。正しく認識された旧字体や異体字もclearです。
- variant: 同じ文字・字種に属する字体や字形の相違。旧字体から新字体、新字体から旧字体、異体字への変換のいずれの方向も含みます。旧字体への変換が常に正しいわけではありません。
- substitution: 異なる文字・字種または別の語への置換。
- unsure: 画像から正しい文字を判定できない場合。readingを省略してください。
- 文脈上自然でも画像にない文字を補わず、旧字体や異体字への変換を推測しないでください。OCR文字列をそのまま正解とせず、画像で確認できる文字だけをreadingに示してください。
- evidenceに画像で確認できない文字列を画像の事実として書かないでください。
- 画像の可視字形を判定し、不可視の異体字セレクタの有無やコードポイントを画像から推測してreadingに付けないでください。入力のUnicode文字列は正規化せず保持し、コードポイントの保持検査は画像の判定とは別に行います。
`

// QA-09の出力形式注記を末尾に保持し、画像や領域一覧には触れない。
export function buildQa10Prompt(basePrompt: string, formatNote: string): string {
  return `${basePrompt}${QA10_PROMPT_NOTE}${formatNote}`
}
