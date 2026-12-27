# OCR-QA-01 合成史料PoC

[設計書](ocr-qa-01.md)のうち、合成画像とOCRを比較して疑義を発見し、原典へ戻れる評価Artifactを残す経路を試した。製品Job・DBへの接続、実史料、外部ProviderとのAPI連携・課金は対象外。

## 再現手順

既存のOCR用Python環境（Pillow、lxml）、固定のALTO 4.4／XLink XSD、日本語フォントを使う。以下はWindowsの例で、出力先は未作成のディレクトリを指定する。

```powershell
& .data/ocr-env/Scripts/python.exe lib/ocr_qa_poc.py prepare .data/ocr-qa-example --font C:/Windows/Fonts/meiryo.ttc
& .data/ocr-env/Scripts/python.exe lib/test_ocr_qa_poc.py
& .data/ocr-env/Scripts/python.exe lib/ocr_qa_poc.py compare-engine .data/ocr-qa-example .data/ocr-qa-engine-example --engine .data/ocr-env/Scripts/ndlocr-lite.exe
```

`prepare` は縦書き二段・ルビ・割注を含むページと横書きページを生成する。合成OCRの生XML相当とALTOは、対照用・異常注入用を分けて保存する。評価器には `review-1.png`・`review-2.png` と `request.json` だけを渡す。 `structure.json` の制御差分と標本定義には期待値が含まれるため、独立試行では見せない。出力は各領域ID、判定、画像上の根拠、任意の候補を含むJSON配列。判読不能は `unsure` とする。

今回の[Codex画像照合の応答](ocr-qa-01-observation.json)は、試行時の v1 プロンプトを含む保存済み入力で再採点できる。以下のディレクトリは当初の試行で作成したもの。現行の `prepare` は[QA-03のv2プロンプト](ocr-qa-03.md)を出力する。

```powershell
& .data/ocr-env/Scripts/python.exe lib/ocr_qa_poc.py score .data/ocr-qa-01-final --evaluator 'Codex session vision; exact model version unavailable' docs/ocr-qa-01-observation.json
```

新たに独立した評価器で実行した場合は、応答を別名で保存して同じ `score` の位置引数に順番に指定する。入力ハッシュ、評価器、評価基準、応答ハッシュ、原典座標を持つ評価Artifactが試行別に作られ、2回目以降は判定の変わった領域が記録される。候補の文字列は校訂結果に反映されない。

## 確認結果

| 項目 | 今回の証拠 |
| --- | --- |
| 機械検査 | 合成OCRの4 ALTO XML（2ページ×2条件）は固定XSD、ページ番号・寸法、行矩形、読み順参照を通過。破損XML・不正位置・不正ページ・読み順参照の拒否を確認。制御条件の文字差分は6領域。 |
| 実エンジンの条件差分 | NDLOCR-Lite 2.0.0 CPUで原典2ページをそれぞれ検出閾値0.2と0.5で処理。4出力のALTOが検査を通過し、両条件で縦10行・横6行、読み順の文字列差分は0。異常を注入した合成OCRの評価とは別試験で、この閾値変更の有効性は判定できない。 |
| AI照合 | Codexの画像入力で青枠の領域とOCRを比較した探索的観測1回。種別と領域の一致で既知異常6/6（100%）、正常領域の誤指摘0/6（0%）、判読不能0、無指摘のまま残った既知異常0。旧字体・欠落・重複・置換を含む。 |
| 原典位置 | ALTOの行矩形を元画像と同寸のプレビューへ描画し、12枠が対応する本文を指すことを画像上で確認した。文字単位の座標と、ルビ親文字・割注の自動判定は未検証。 |
| 再現性 | 応答から同じ結果を再採点する手順は確認済み。今回のCodexセッションは標本作成にも関与しており、ブラインド評価やモデル版固定の独立反復は未確認。 |

検出率・誤指摘率は少数の合成領域に対する評価器の観測。実史料の精度指標や正式合格へ一般化しない。CER・WERは今回算出していない。

同一入力を新規セッション2回で評価した後続結果は[OCR-QA-02 独立反復検証](ocr-qa-02.md)を参照する。
