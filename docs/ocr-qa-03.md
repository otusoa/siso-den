# OCR-QA-03 評価器の応答契約・空間認識改善

[QA-02](ocr-qa-02.md)では、枠外の注記による誤指摘と、プロンプトと応答検証器の契約差が2試行とも発生した。QA-03では、画像・OCR・座標を固定し、指示と応答契約を揃えて再評価した。

## 評価契約

| 判定 | 意味 | `reading` |
| --- | --- | --- |
| `clear` | 青枠内の本文と対象OCRが一致する | 省略 |
| `unsure` | 判読または照合できない | 省略 |
| 疑義種別 | 青枠内の本文と対象OCRの差を画像から説明できる | 判読できた場合のみ、空でない候補を任意で返す |

青枠外は周辺文脈。枠外のルビ・割注・注記の存在だけでは疑義にしない。`annotation` は、周辺の注が対象のOCR文字列に混入したことを画像から確認できた場合に使う。領域ID、判定、画像上の根拠は全件必須。成果には実際の入力Manifestとプロンプト版を記録する。

## 独立再評価

前回と同じ合成2ページ・12領域を、会話履歴を共有しない別々の新規Codexセッションで評価した。各セッションに画像2枚とリクエストだけを渡し、注入箇所・正解・前回の応答は渡していない。QA-02のManifestと照合したところ、ハッシュが変わったのは `request.json` のみ。新しいプロンプトは `ocr-qa-image-v2`、入力ManifestのSHA-256は `b623c201c09eee00a7186e6564c923baa145ce2be2d8b5558c6da9f606bb228a`。詳細なモデル版・乱数設定は取得できない。

| 指標 | QA-02 A / B | QA-03 A / B |
| --- | --- | --- |
| 無修正で正規の応答検証を通過 | 拒否 / 拒否 | 受理 / 受理 |
| 既知異常を正しい領域・種別で検出 | 6/6 / 6/6 | 6/6 / 6/6 |
| 正常領域の誤指摘 | 1/6 / 1/6 | 0/6 / 0/6 |
| 判読不能 | 0/12 / 0/12 | 0/12 / 0/12 |
| 試行間の判定差 | 0/12 | 0/12 |

QA-02の検出・誤指摘の数は診断用に取り出した判定の集計。QA-03は[試行A](ocr-qa-03-trial-a.json)・[試行B](ocr-qa-03-trial-b.json)の原応答から評価Artifactを各1件生成した。両試行で、枠外に割注がある P1-5 は `clear` だった。今回の標本では「実際に注がOCRに混入したケース」の検出や、初見のページへの一般化は未確認。

```powershell
& .data/ocr-env/Scripts/python.exe lib/ocr_qa_poc.py prepare .data/ocr-qa-03-replay --font C:/Windows/Fonts/meiryo.ttc
& .data/ocr-env/Scripts/python.exe lib/ocr_qa_poc.py score .data/ocr-qa-03-replay --evaluator 'Independent Codex sessions; exact model version unavailable' docs/ocr-qa-03-trial-a.json docs/ocr-qa-03-trial-b.json
```

## 後続の検証

- **[OCR-QA-04](ocr-qa-04.md)**は、枠外に注が存在するだけの正常対照と、注がOCRへ実際に混入した異常対照を追加し、機械検査まで実施済み。拡張標本でのAI評価は保留。
- **OCR-QA-05**は利用許諾済み実史料で限定評価する。実史料の利用・送信条件を確認し、参照が得られた範囲のみ精度指標を算出する。
- **OCR-QA-06**は製品Job・Run・Artifactへの統合を検討する。既存の認可、入力版、来歴、送信・費用制御を再利用できる範囲と必要な検証を整理する。
