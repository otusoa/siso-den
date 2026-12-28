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

## 2026-12-29 追記: §9「指標と証拠の区分」「送信・費用」の検証

Track B の413調査などから Track A の OCR-QA-01 へ戻り、[設計書](ocr-qa-01.md) §9 の未検証だった2項目を確認した。外部送信・実課金・実史料は使用していない。

### 指標と証拠の区分（CER・WER）

[ocr_qa_reference.py](../lib/ocr_qa_reference.py) と [test_ocr_qa_reference.py](../lib/test_ocr_qa_reference.py) を追加した。文字単位の Levenshtein 距離を置換・削除・挿入に分解し（同距離時は斜め→削除→挿入の決定的バックトレース）、CER は `(置換＋削除＋挿入)/参照文字数` で計算する。既定は正規化なし（`normalization: "none"`）で、IVS・異体字を同一視しない。

- 手計算との一致: 置換1・削除1・挿入1の個別例（各 `1/7`）、異体字・IVS差（IVS `U+E0100` の有無は原表記のコードポイント差として計数）、WER（分割方法・辞書版を固定した場合に置換1・挿入1／分母3で `2/3`）が実装値と一致した。
- 算出見送りの区分: 参照なし（`reference_missing`）、参照未確認（`reference_unverified`）、分母0（`empty_reference`）、判読不能（`hypothesis_unreadable`）、単位・正規化・WER分割が未確定（`unit_undefined`）はすべて `status: "withheld"`・`value: null` と理由付きで返し、CERや正答率を推定しない。`unsure` 応答や未独立校合の参照を確定指標へ混ぜない。
- 合成標本での算出: 合成生成時の埋込み文字列（独立人間校合済みの実史料参照ではない）を参照に `SAMPLES` 12領域を計算し、非clearの6領域すべてで `distance=1`・clearの6領域で `0`、全領域連結の原表記比較で置換2・削除2・挿入2、距離6・分母93・CER=`6/93` を確認した。結果JSONはGit管理外の `.data/ocr-qa01-cer-reference.json` に保存（再生成コマンド: `& .data/ocr-env/Scripts/python.exe lib/ocr_qa_reference.py .data/ocr-qa01-cer-reference.json`）。
- テスト実行: `.data/ocr-env/Scripts/python.exe -m unittest discover -s lib -p 'test_ocr*.py'` で **16件 OK**（合成PDFのOCRスモーク含む）。

### 送信・費用（既存製品評価経路の隔離再検証）

QA-06/07 で実装した製品評価経路が §9 の送信・費用条件をどこまで満たすか、隔離PostgreSQL（`siso-qa06-isolated`、`127.0.0.1:55436`）の新規専用DB `siso_qa07_qa01_recheck` で再実行して確認した。`apps/server` から実行:

```powershell
$env:SISO_QA07_DB_URL="postgresql://postgres:<ローカル管理者パスワード>@127.0.0.1:55436/siso_qa07_qa01_recheck"
node --experimental-transform-types --test src/evaluation/product.test.ts
```

`--experimental-transform-types` がないと `input.ts` の TypeScript parameter property で strip-only モードが構文エラーになるため付ける。結果は **15テスト中 13 pass・fail 0・skip 2**（skip は `SISO_QA07_BROWSER=1` を必要とするブラウザUIの2件で、送信・費用の判定対象外）。所要約94秒。

| §9 送信・費用の条件 | 今回の確認 |
| --- | --- |
| 拒否時の通信ゼロ | 許諾拒否・送信直前の許諾失効・予算不足・送信前記録失敗、およびモック無効時に実Provider環境変数があっても拒否される経路で、送信・成果ともに0件 |
| 二重確定・二重精算ゼロ | 再試行冪等性・完了後の再投入で、重複送信・重複精算・重複成果が発生しないことを確認 |
| 送達不明は照合へ・取消後の再送なし | `unknown` 結果は再試行時に `reconcile` を優先して再送0件。`unknown` 後の取消競合でも照合・精算（lost時は予約返却）され成果は残らない |
| 予算の上限超過ゼロ | 今回は予算不足での拒否を確認。並行予約で上限を守ることはQA-06の隔離検証記録（本ファイルには再実測しない）を参照 |
| 試行別の所要時間・使用量・費用状態 | `siso.attempts` に `outcome`（`settled`/`lost`）・`usage_units`・精算額が残ることは確認。試行別 `durationMs` の独立カラム保存はなく、実Provider経路のみ Attempt `result` の `meta` に `durationMs`・`costUsd` を残す（[QA-08](ocr-qa-08.md)）。モック経路の所要時間の独立記録は未確認 |

### 引き続き保留の判定

§9 の「指標と証拠の区分」は合成固定参照で手計算一致を確認したが、独立人間校合済み参照でのCER検証ではない。「送信・費用」もモック・隔離DBでの確認であり、実Providerでの課金不明や本番DBの予算競合の網羅検証ではない。また「評価器の効果・限界」で求める事前合意した種別別・全体の判定条件は未合意のままである。したがって OCR-QA-01 の設計書合格判定は **引き続き保留** とし、`decisions.yml` や登録PoCの状態は変更しない。
