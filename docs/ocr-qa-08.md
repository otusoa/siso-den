# OCR-QA-08 実Provider接続・マルチモデル比較基盤

実施日: 2026-12-28。作業ブランチ `feat/ocr-ui`（コミット・push・マージは行っていない）。DBマイグレーション・新規テーブル・新規npm依存の追加はない。

## 1. 判定と接続範囲の区別

**Kimi・Qwen・Gemini の3モデルすべてで、合成史料画像のみを使った実接続（画像入力・OCR文字列の同時送信・JSON応答・Usage・実請求費用の取得）とマルチモデル比較に成功した。** Zodによる既存契約の検証、独立予算の原子予約・精算、Fail-Closed、再送抑制も隔離PostgreSQLと実通信の双方で確認した。

ただし接続経路を正確に区別する。

- **今回の実接続で使用した経路**: OpenCode の従量課金（Console、残高払い `billing_source: "balance"`）ゲートウェイ `https://opencode.ai/inference/openai/v1` です。ユーザーの明示方針（「OpenCodeで使っているAPIキーを流用したい」「opencode goではなく従量課金を使う」）に従いました。
- **Provider直契約API（`api.moonshot.ai` / DashScope / Google直接API）への実接続**: 未実施。3社の直接契約キー（`MOONSHOT_API_KEY` / `DASHSCOPE_API_KEY` / `GEMINI_API_KEY`）は未設定でした。Moonshot・DashScopeの直接OpenAI互換APIは、共通アダプターに `*_BASE_URL` と個別APIキーを設定すれば同じ形式で呼べますが、実接続は検証していません。GeminiのGoogleネイティブ形式（`generateContent`）はA+B方式の統一のため本実装から外し、共通OpenAI Chat互換形式で接続しています（OpenCode経由ではGeminiもこの形式で動作を確認済み）。

### 方式選定（事前調査とユーザー承認）

実装の途中でユーザーから「いきなり3種類のアダプターを実装しないで、OpenCode共通ゲートウェイ／OpenAI互換1本／独立3本の比較調査を先に報告せよ」と指示があり、実装を中断して調査結果を報告した。比較の結果、ユーザー承認を得て **A+B方式（OpenCode共通ゲートウェイ＋OpenAI Chat Completions互換の共通アダプター1本）** で実装した。下書きとして作成していた3個別アダプターは削除済み。

判断の根拠:

- 公式の `@opencode/sdk` はエージェント実行ホスト（セッション・ツール・worktree）であり、状態なしの画像推論クライアントではない（`opencode-ai` 1.19.6・SDKともに **MIT** でAGPLではない）。HTTPS APIを `fetch` で直接呼ぶため新規npm依存はゼロ。
- OpenCodeのモデルカタログ（`GET https://opencode.ai/inference/v1/models`・200）では、推奨ルートがモデルごとに異なる（実測: `kimi-k3.1-pro` は `chat-completions`、`qwen3.8-flash` は `messages`、`gemini-3.5-flash-lite` は `interactions`）。
- それにもかかわらず、OpenCodeのOpenAI Chat互換エンドポイント（内部で形式変換）に3モデルすべて `image_url`（base64 data URL）＋OCR文字列＋プロンプトを送って **すべてHTTP 200・JSON本文・Usage・`usage.cost` を返した**（方式Bの成立を実測で確認）。
- `kimi-k3.2-flash` はOpenCodeの推論モデルカタログにも存在せず、Kimi公式APIの料金ページでも「APIでは未提供」と記載されていた（`kimi-k3.1-pro` 等を環境変数で指定）。

参考一次資料（2026-12-28 取得）:

- Kimi公式: `https://platform.kimi.ai/docs/api/chat`（旧 `platform.moonshot.ai` から301）、`https://platform.kimi.ai/docs/pricing/chat`。Base URL `https://api.moonshot.ai/v1`、`image_url` のdata URL対応、`response_format` の `text` / `json_object` / `json_schema` 対応、`usage.prompt_tokens` / `completion_tokens` / `total_tokens` を確認。未認証 `GET https://api.moonshot.ai/v1/models` は401 `{"error":{"type":"incorrect_api_key_error",...}}`、ヘッダ `msh-request-id`。
- DashScope公式エンドポイント未認証プローブ: `https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models`（国際）・`https://dashscope.aliyuncs.com/compatible-mode/v1/models`（北京）はともに稼働（401、OpenAI形式エラー、本文 `request_id` とヘッダ `x-request-id`）。リージョン選択とWorkspace ID（`X-DashScope-WorkSpace`）は環境変数で切替可能。Workspaceヘッダの実送信は今回未実施。
- Gemini公式: `https://aistudio.google.com/api-reference/generate-content`（`ai.google.dev/api/generate-content` から301）。`systemInstruction`・`inlineData`・`responseMimeType`・`usageMetadata`、画像形式とリクエスト総計20MB制限を確認。未認証 `GET https://generativelanguage.googleapis.com/v1beta/models` は403 `PERMISSION_DENIED`。
- OpenCode公式: `https://opencode.ai/docs/zen/`（OpenAI Chat `https://opencode.ai/inference/openai/v1/chat/completions`、Anthropic `/inference/anthropic/v1/messages`、Google `/inference/google/v1beta` を記載）、`https://opencode.ai/docs/console/`（`Authorization: Bearer $OPENCODE_API_KEY`、残高追加 `/console/billing#add-credits`、支出上限UI `/console/budgets`）。

## 2. 実装内容

新規ファイルは `apps/server/src/evaluation/providers/` と `apps/server/scripts/` に集約し、既存の評価Artifact契約・公開DTO・OCRエンジン・原典/ALTO・校訂/採用APIは変更していない。

| ファイル | 役割 |
| --- | --- |
| `providers/types.ts` | Provider共通インターフェース（`ProviderAdapter`・`ProviderCallInput`・`ProviderCallResult`）と型。Provider識別子・モデルID・画像・OCR文字列・プロンプト・タイムアウト・AbortSignal・応答本文・Usage・実行時間・request ID・エラー分類を共通の型で扱う。 |
| `providers/config.ts` | 環境変数からの設定読込。モデルIDのハードコードはしない（未設定なら送信拒否）。Base URLは `https:` のみを許可し、平文 `http:` はローカル検証のloopbackに限る（URL内のユーザー名・パスワード・クエリも拒否）。OpenCodeログイントークンを子プロセスからサーバー側でのみ読む任意の補助経路（`resolveApiKey`、キーをログ出力しない）。 |
| `providers/guarded-http.ts` | AI-HのPEP（Guarded Fetch）相当の共通HTTP層。実送信ボディのSHA-256を事前承認値と照合して不一致ならfetchせず拒否、`redirect: 'manual'` でリダイレクトを一切追わない、`AbortSignal.timeout` と外部Abortの区別、`Content-Length` 上限、キーの `[REDACTED]` マスク、HTTPステータスと `error.code` からのエラー分類。 |
| `providers/openai-compatible.ts` | 共通Providerアダプター1本。Moonshot・Qwen・Geminiを `model` の指定で切り替える。`temperature` はモデルカタログで非対応のものがあるため既定では送らず、`response_format: {type:'json_object'}` も既定では付けない（理由は §4）。Usageと `usage.cost`（実請求額）・`opencode.billing_source` を抽出し、外枠のコードフェンスだけを剥がして本文を返す（JSON検証は別層のZod）。 |
| `providers/common.ts` | 実請求 `cost` 優先・なければ版付き料金マスター（`PriceBook`）から算出する費用計算。両方欠落なら0円にせず `null` を返す。見積トークン（PNGのIHDR寸法から画像トークンを推定）と安全係数で事前予約額を計算し、セント切り上げで保守的に丸める。 |
| `providers/budget-ledger.ts` | 新規テーブルを作らず既存 `siso.budgets` を使う予算台帳。費用行2つ（`qa08:budget:global` と `qa08:budget:provider:<kind>`）に加え、実行回数カウンタ行（`<globalLabel>:count`。単位は1回）を用意し、1つのアドバイザリロック下の同一Txで3行を更新する。これにより実行回数上限は複数プロセス・Worker間でも共有される。見積0・上限0は常に拒否し（Fail-Closed）、`limit_cents` は設定値へ同期、`used_cents`・`reserved_cents` は累積保持する。 |
| `providers/bridge.ts` | 共通アダプターを既存の `EvaluationMockBoundary`（`ocr:evaluate` Task）へ繋ぐ。AI-Hの許諾条件（`realSendEnabled`・許可 `sourceId` 一覧・ペイロードSHA-256一致）を `maySend` で判定し、承認した実リクエストボディのSHA-256を保持して `call` 時にアダプターへ束縛する。ペイロード改変・未承認ならHTTPを呼ばない。`billing_source` が想定外なら成果を確定せず実費だけ精算する。`reconcile` は同期HTTPの再取得APIが無いため常に `'lost'` を返し再送しない。 |
| `providers/comparison.ts` | QA-01〜04系の正解ラベル付き合成データの読み込み（`manifest.json` の全ファイルSHA-256検証、さらに **既知の合成データの `manifest.json` SHA-256許可リスト** `ALLOWED_SYNTHETIC_MANIFEST_SHA256` で出所を固定。ラベルが無い実史料や実史料にラベルを付けた任意ディレクトリは拒否し、テスト用fixtureはコードからの明示フラグを要求）。QA-03の `validate_decision` をZodで再現した契約検証（`clear`/`unsure` への `reading` 拒否・キー制限・全領域網羅）と採点。DB予算予約を介したモデル別実行と集計（正解あり合成と正解なし実史料の集計分離）。実費が予約額・1回上限を超えた試行や課金源不正は指標計算・正常扱いをしない。 |
| `src/worker/evaluation-task.ts` | `EvaluationMockBoundary` に任意フィールド（`estimateCostCents`・`budgetHooks`）を追加。未指定の従来モック経路は既存のSQL・予算・例外処理のまま維持する。実Provider経路では予約・許諾・Attempt記録（`send_pending`）を同一Txで確定し、送信前再確認失敗・事前拒否・結果不明・正常時のそれぞれで予約精算を行う。Attemptの `result` 列（DB上は `text`）には来歴メタデータ（トークン数・実費 `costUsd`・request ID・`requestBodySha256`・`durationMs`・`modelId`・`payloadHash`・`errorClass`）のみをマージし、画像Base64・モデル生本文・キーは書き込まない。 |
| `src/worker/index.ts` | 既定は従来の無通信ローカルモック。`SISO_EVALUATION_PROVIDER` に `moonshot`/`qwen`/`gemini` を明示したときだけ実Provider境界を組み立てる（さらに `SISO_EVALUATION_REAL_SEND_ENABLED=true` と許可ソースID・非ゼロ予算が必要）。 |

### 費用管理の設計判断（AI-Iとの対応）

- **独立予算とFail-Closed**: 全体・Provider別・1リクエスト上限・実行回数上限をアプリ側で持つ。予算環境変数が未設定なら上限0円＝有料送信不可とする（4.20 USDを暗黙の利用可能予算にしない）。予算の`used_cents`は設定変更後も累積するため、Provider側残高を信用せずアプリ側台帳を正本にできる。
- **実Usage・実請求額での精算**: 事前予約額（見積または無料料金表未設定時の上限額）を予約し、応答後は実請求 `usage.cost`（USD）を正確な値として `attempts.result` の `costUsd` に保存する。DBの `cost_cents` / `used_cents` は整数セント列のため切り上げ（課金がある1セント未満も0セントにしない）で精算し、予約残は返却する。`cost` が無い場合は版付き料金マスター（`*_PRICE_INPUT_USD` / `*_PRICE_OUTPUT_USD` USD per 1M）から算出し、料金マスターも無ければ0円にせず `usage_missing` として失敗にする。
- **課金源の照合**: OpenCode経由では `usage.opencode.billing_source` が `"balance"`（従量課金残高）の場合のみ成果を確定する。`"go"` 等の別課金源や欠落があればRunを `billing_source_denied` で失敗させるが、既に発生した実費 `cost` は予算の `used_cents` に加算する。
- **結果不明時の保守精算と再送防止**: タイムアウト・接続切断・5xx・Usage欠落など到達・課金が不明なもの（`ambiguous: true`）は、0円とみなさず事前予約額を `used_cents` へ消費扱いにしてRunを失敗終端にする（Graphileへの例外再投入で自動再送を誘発しない）。プロセス強制終了などで `send_pending` が残ったRunの再開時は `reconcile`（`'lost'`）だけを行って同じく保守精算し、HTTP再送0件にする。予約時と異なるモデルID・ProviderやManifest不整合で再開した `send_pending` も、対象外のモデルを再呼出しすることなく予約を保守精算して回収するため滞留しない。HTTP呼出し前のキャンセル（Abort）は未送信が確定しているため、予約を全額返却して `cancelled` で終了する。実費が事前予約額や1回リクエスト上限を超えた場合は、実費だけを `used_cents` に計上して `request_cost_exceeded` で失敗とし、成果を確定させない（以後の予約も残高不足で停止する）。既に `failed`/`succeeded` のRunを再投入しても何もしない（冪等）。

## 3. 環境変数と `.env.example`

`.env.example` に変数名だけを追加した（値・キー本文は記載していない）。実 `.env` には何も書き込んでいない。

- キー・モデル・接続先: `MOONSHOT_API_KEY` / `MOONSHOT_MODEL` / `MOONSHOT_BASE_URL`、`DASHSCOPE_API_KEY` / `DASHSCOPE_MODEL` / `DASHSCOPE_BASE_URL` / `DASHSCOPE_WORKSPACE_ID`、`GEMINI_API_KEY` / `GEMINI_MODEL` / `GEMINI_BASE_URL`。
- OpenCode従量課金の流用: `SISO_EVALUATION_USE_OPENCODE`（`true` でOpenCodeのChat互換URLと `OPENCODE_API_KEY` を使用）、`OPENCODE_API_KEY`、`SISO_EVALUATION_OPENCODE_TOKEN_HELPER`（`true` または `OPENCODE_API_KEY` 未設定かつ `opencode-console.exe` が存在する場合に `token` サブコマンドからサーバー内で取得）、`SISO_OPENCODE_HELPER_PATH`。個別の `*_API_KEY` が最優先される。
- 予算・上限・料金・タイムアウト: `SISO_QA08_TOTAL_BUDGET_USD` / `MOONSHOT_BUDGET_USD` / `DASHSCOPE_BUDGET_USD` / `GEMINI_BUDGET_USD`、`SISO_QA08_MAX_REQUEST_USD`（未設定時の既定は100セントだが全体・Provider予算が0なら送れない）、`SISO_QA08_MAX_REQUESTS`（既定20）、`SISO_QA08_TIMEOUT_MS`（既定60000）、`*_MAX_OUTPUT_TOKENS`（既定4096）、`*_PRICE_INPUT_USD` / `*_PRICE_OUTPUT_USD` / `SISO_QA08_PRICING_VERSION`、`SISO_QA08_JSON_OBJECT_MODE`、`*_TEMPERATURE`。
- Worker許可制御: `SISO_EVALUATION_PROVIDER`、`SISO_EVALUATION_REAL_SEND_ENABLED`、`SISO_EVALUATION_ALLOWED_SOURCE_IDS`（カンマ区切りの合成史料ID）。公開評価API（`GET /api/evaluations/runs/:id` など）は引き続きAttemptの `result` 列を返さないため、来歴メタデータをブラウザへ漏らさない（従来の `GET /api/runs/:id` での `ocr_evaluate` 非公開化もQA-07回帰で確認済み）。

## 4. 最初の実接続（Kimi・合成画像1枚）

`apps/server/scripts/ocr-qa-08-smoke.ts` を使い、QA-04の合成1ページ目の青枠画像 `review-1.png` 1枚とその6領域のOCR文字列を同時入力して実施した（独立予算: 全体 $0.50 / Kimi別 $0.25 / 1回上限 $0.10 / 最大30回）。記録はローカルの `.data/ocr-qa-08-kimi-smoke.json`。

### 途中で観測した実測の問題（JSON応答の包み）と解決

1. 1回目・2回目の試行では、プロンプトが「全領域について id、status…を返してください」という記述で、1回目はさらに `response_format: {type:'json_object'}` を指定していた。結果、Kimiは中身の判定が6領域すべて正解ラベルと一致しているのに、**トップレベルを `{"results":[...]}` のオブジェクトで包んで返し**、Zodの配列スキーマが2回とも拒否した（`Invalid input: expected array, received object`）。
2. `response_format: json_object` は文字通りトップレベルJSONオブジェクトを要求するモードであり、既存の評価Zodスキーマ（`results.ts`・QA-03ともにトップレベル配列）とは相性が悪いと分かった。一方で、包みを勝手に剥がして正常扱いにすると「不正な応答を正常な評価結果として保存しない」原則に反する。
3. そこで、既定では `response_format` を付けず、全モデルに共通の明示フォーマット注記 `JSON_ARRAY_FORMAT_NOTE`（「先頭が `[` のトップレベルJSON配列で返し、オブジェクトで包まない・フェンスも付けない」）をプロンプトへ加える設計に修正し、Zod検証は緩めなかった。比較ではこの版を `ocr-qa-image-v2+json-array-v1` として記録している。

### 最終スモークの確認結果（全項目成功）

| 確認事項 | 結果 | 値・根拠 |
| --- | --- | --- |
| API認証 | 成功 | HTTP 200（OpenCodeの従量課金トークンを `Authorization: Bearer` で送信） |
| 画像入力 | 成功 | 合成 `review-1.png`（880×590 PNG、base64 data URL）を1枚送信 |
| OCR文字列との同時入力 | 成功 | 同一リクエストのtextパートに6領域の `regionList` JSONを同送 |
| 正常応答 | 成功 | `durationMs: 12475`、空でない本文 |
| JSON応答の検証 | 成功（Zod） | `parseQaResponseWithZod` 合格（6領域・`clear`への `reading` なし） |
| Usage取得 | 成功 | `prompt_tokens` / `completion_tokens` 等を取得し `usageUnits` へ反映 |
| 実際の料金の記録 | 成功 | `costUsd: 0.016894`（`costSource: provider_reported`、実請求値）、`billing_source: "balance"`。予算台帳は $0.016894 → 2セント切り上げで精算し `used_cents` が 5→7 に増加、`reserved_cents: 0` |
| Provider request ID | 取得成功 | ヘッダ `x-opencode-log-id` の値 `01a2b89f-f122-75a6-be6b-89f3dfef9b6d` |
| タイムアウト・エラー時の処理 | 自動テストで検証（実APIでの強制タイムアウトは課金を避けるため未実施） | ローカルHTTPスタブでのタイムアウト（`timeout`）・切断（`network_error`）・5xx・401/404/400/429 は、すべてDB上の予約とRun終端が設計どおりになることを `siso_app` で確認済み |
| 実送信ペイロードSHA-256 | 記録済み | `457b9cca018b84d852edd033bc263694b6ec427fae143885378d012527551918` |

## 5. マルチモデル比較結果（正解ラベルあり合成データ）

### 入力の固定条件

3モデルに、以下の同一の画像・OCR文字列・評価枠（`review-1.png`・`review-2.png` の青枠）・プロンプトを与えた（正解ラベル `expectedStatuses` や注入情報は一切渡していない）。

- プロンプト: `ocr-qa-image-v2` 原文＋共通注記、記録上のプロンプト版 **`ocr-qa-image-v2+json-array-v1`**（トップレベル配列の強制とZod検証のための版。温度は送信省略、生成トークン上限はモデルごとの環境変数: Kimi 8192 / Qwen 4096 / Gemini 4096）。
- データセットA（QA-03系・`SAMPLES`）: 元の `.data/ocr-qa-03` の `structure.json` には `expectedStatuses` が未記録だったため、生成定義 `lib/ocr_qa_poc.py` の `SAMPLES` と `request.json` の全OCR文字列・`controlledDifferences` の6差分IDが厳密に一致することを検証し、Git管理外の `.data/ocr-qa-08-qa03-labeled` にラベル付きコピーとして作成した（元の `.data/ocr-qa-03` は無変更。生成器上の名前は `qa-01`、正解は `clear` 6・`missing` 2・`duplicate` 2・`substitution` 1・`variant` 1）。
  - 入力Manifest SHA-256: `9fd371058adc24e3555367b388df970a6717a696822c462804b2a0893331f271`
- データセットB（QA-04・既存 `.data/ocr-qa-04`）: 正解は `clear` 6・`annotation` 4・`missing` 1・`duplicate` 1。`manifest.json` のSHA-256を再検証して使用。
  - 入力Manifest SHA-256: `4fe837896355c7ec9126aeddc79fe5244eb11375ea14cdd278d40fcc5797aafc`

### モデル別の総合比較（各データセット1試行・計2試行/モデル）

| モデル（Provider） | JSON契約適合率 | 既知異常の検出（正解種別一致） | 正常領域への誤指摘 | 判読保留（`unsure`）の使われ方 | 処理時間（平均 / 個別） | 実請求費用（2試行合計） |
| --- | --- | --- | --- | --- | --- | --- |
| **Kimi `kimi-k3.1-pro`** | 2/2（100%） | QA-03系 5/6、QA-04 6/6（平均91.7%） | 0/12（0%） | `unsure` は0件。見逃し1件は保留でなく `clear` 誤判定 | 平均24,015 ms（12,817 / 35,213 ms） | **$0.07443** |
| **Qwen `qwen3.8-flash`** | 2/2（100%） | QA-03系 5/6、QA-04 6/6（平均91.7%） | 0/12（0%） | `unsure` は0件。見逃し1件は `clear` 誤判定 | 平均27,755.5 ms（41,316 / 14,195 ms） | **$0.00309114**（Kimiの約1/24） |
| **Gemini `gemini-3.5-flash-lite`** | 2/2（100%） | QA-03系 2/6、QA-04 0/6（平均16.7%） | 0/12（0%） | `unsure` は0件。5領域を `clear` と誤判定し、残りも誤種別 | 平均2,693.5 ms（2,713 / 2,674 ms） | **$0.0035513** |

いずれのモデル・試行も課金源は `billing_source: "balance"` だった。全員 `json_object` なしのプロンプト指定だけで有効なトップレベルJSON配列を返した。

### カテゴリ別内訳とモデル比較の所見

| 観点 | Kimi `k3.1-pro` | Qwen `3.8-flash` | Gemini `3.5-flash-lite` |
| --- | --- | --- | --- |
| 文字欠落（`missing`） | 3/3（100%） | 3/3（100%） | QA-03系2/2、QA-04 0/1（計2/3） |
| 重複（`duplicate`） | 3/3（100%） | 3/3（100%） | 0/3（正解以外の疑義種別へ誤分類。`clear`誤判定は0） |
| 置換（`substitution`） | 1/1 | 1/1 | 0/1（`clear`誤判定） |
| 旧字体・字形相違（`variant`） | 0/1（`P1-2` の「川邊→川辺」を `clear` と誤判定） | 0/1（同じ `P1-2` を `clear` と誤判定） | 0/1（`clear` 誤判定） |
| ルビ・割注・注記の混入（`annotation`） | 4/4（100%） | 4/4（100%） | 0/4（3件を `clear`、1件を別種別と誤判定） |
| 検出した疑義への候補 `reading` の付与 | QA-03系 5件中、QA-04 6/6 | QA-03系 0件、QA-04 6/6 | 0件 |
| 照合根拠 `evidence` の平均文字数 | 36 / 42 文字（具体的な字句の差を記述） | 41 / 41 文字（具体的） | 8 / 9 文字（短く表層的） |

所見（小規模な合成標本での1試行ごとの結果であり、一般化はしない）:

- **KimiとQwenは同じ検出品質で、Qwenのコストが桁違いに低い**: Kimi・Qwenともに `P1-2`（旧字体「邊」の `variant`）だけを `clear` とし、それ以外の異常（欠落・重複・置換・注混入4件）をすべて正しい種別で検出し、正常領域の誤指摘は0だった。Qwenは注混入と正常枠外注の対照も4/4・4/4で合わせ、費用はKimiの約1/24だった。処理時間はQwenが1回41.3秒とばらつきがあり、Kimiは reasoning が大きいモデルなので平均24秒・最大35秒だった。
- **JSON契約適合と検出品質は独立**: `gemini-3.5-flash-lite` はJSON契約は100%通り処理も約2.7秒と速いが、この盲検プロンプトでは注混入を1件も検出できず `clear` や誤種別へ流しており、OCR品質評価器としての単独利用には適さない傾向だった。
- 比較の記録物（`promptVersion`・モデルID・Provider・`inputManifestSha256`・実ペイロードハッシュ `requestPayloadSha256`・`requestId`・Usage・実費・Zod結果・原応答本文）はすべてローカルの `.data/ocr-qa-08-comparison.json` に保存してある（Git管理外。公開APIやDBには書き込まない）。実ペイロードSHA-256の一覧:

| モデル | データセット | 実ペイロードSHA-256（`requestPayloadSha256`＝`requestBodySha256`） | `x-opencode-log-id` |
| --- | --- | --- | --- |
| `kimi-k3.1-pro` | QA-03系 | `81bb8372774e8b28c94d39321a652dc51a6023403323a312f680afb5a576b7eb` | `01a2b8a1-25e2-77d4-9cb2-e1db0cdb948f` |
| `kimi-k3.1-pro` | QA-04 | `d0d37b6957999500b17f5911c5e98e6c689627aab2c1e976d9b1cbeb14e81c84` | `01a2b8a1-5814-7906-bc89-5b990698cda0` |
| `qwen3.8-flash` | QA-03系 | `4232c47cfc58a4826e9bea3c82d3cc8a46293c6069f8f161dfd6e260e0db3d33` | `01a2b8a1-e1ed-73a2-93c8-70505d3d11c4` |
| `qwen3.8-flash` | QA-04 | `cb404cb6a9cb2eafaf2e9b19e989b8dfa8edc0f82b3a858e8d5775bf4b487f5d` | `01a2b8a2-8362-785b-871a-0eac583f3683` |
| `gemini-3.5-flash-lite` | QA-03系 | `2f60675ee7ebe1017557fe70ec74a413b6e50416689032747e6f8d4624578897` | `01a2b8a2-badc-7ac1-96bf-5d19836c328a` |
| `gemini-3.5-flash-lite` | QA-04 | `3b8e885352bdcf69fe37b3a8d1d5ca93a18d75e291df673f230953d8669ce997` | `01a2b8a2-c5e3-7fd8-b7dd-fbe5cd4da5a4` |

### 正解あり合成データと正解なし実史料の分離

比較レポートの集計は `labeledSynthetic`（正解ラベル検証済みの合成データのみ）にのみ入れる構造とし、`unlabeledReal` は常に空のまま分離している。比較ランナーは `structure.json` の `expectedStatuses` が無いディレクトリを拒否するため、正解ラベルの無い実史料を誤って合成データの品質率に混ぜることはできない。**実史料（『神理教々祖御日誌』など）は今回の実Provider接続・比較では一切送信していない。**

## 6. 実Usage・実費用の記録と独立予算台帳の突合

実接続は検証専用コンテナ（`127.0.0.1:55436` の `siso-qa06-isolated`）内の専用DB `siso_qa08_live` に作った `siso.budgets` 台帳（行ラベル `qa08:budget:*`）で予約・精算を行った。開発用DB（`55433`）や製品DBは使っていない。

### スクリプト経由の実支出と台帳の対応

| 実行 | モデル | 実請求 `costUsd`（USD） | `billing_source` | DBへの精算額（セント切り上げ） | 結果 |
| --- | --- | --- | --- | --- | --- |
| スモーク1回目 | `kimi-k3.1-pro` | $0.01842 | `balance` | 2セント | HTTP成功だが応答包みでZod拒否（費用は発生） |
| スモーク2回目 | `kimi-k3.1-pro` | $0.022562 | `balance` | 3セント | 同上（費用は発生） |
| スモーク3回目 | `kimi-k3.1-pro` | $0.016894 | `balance` | 2セント | 全確認項目合格 |
| 比較 1 | `kimi-k3.1-pro`（QA-03系） | $0.02232 | `balance` | 3セント | Zod合格・5/6検出 |
| 比較 2 | `kimi-k3.1-pro`（QA-04） | $0.05211 | `balance` | 6セント | Zod合格・6/6検出 |
| 比較 3 | `qwen3.8-flash`（QA-03系） | $0.0022604 | `balance` | 1セント | Zod合格・5/6検出 |
| 比較 4 | `qwen3.8-flash`（QA-04） | $0.00083074 | `balance` | 1セント | Zod合格・6/6検出 |
| 比較 5 | `gemini-3.5-flash-lite`（QA-03系） | $0.002022 | `balance` | 1セント | Zod合格・2/6検出 |
| 比較 6 | `gemini-3.5-flash-lite`（QA-04） | $0.0015293 | `balance` | 1セント | Zod合格・0/6検出 |
| **合計** | | **$0.13894844** | | **合計20セント** | |

DB照会での最終的な台帳残高（全件 `reserved_cents = 0`）:

- `qa08:budget:global`（最終 limit 80セント）: **`used_cents = 20`**
- `qa08:budget:provider:moonshot`（limit 50セント）: `used_cents = 16`（2+3+2+3+6）
- `qa08:budget:provider:qwen`（limit 25セント）: `used_cents = 2`
- `qa08:budget:provider:gemini`（limit 25セント）: `used_cents = 2`
- Provider別3行の `used_cents` 合計（16+2+2=20）と全体行の `used_cents`（20）が一致し、予約漏れがないことを確認した。

なおスクリプト化の前に形式確認のために手で行った4回の実リクエスト（Kimi $0.003842・Qwen $0.0001547・Gemini OpenAI経路 $0.0004499・Gemini Googleネイティブ経路 $0.0004492）も別途課金されており、その実費合計は **$0.0048958** である。今回の調査・検証全体の実請求合計は **$0.14384424（約0.144 USD）** で、独立に設定したアプリ側上限（最終でも全体 $0.80）や4.20 USDの候補額を大きく下回る。台帳の `used_cents`（20セント）は1セント単位の切り上げによる保守額であり、小数ドルの実請求値は上表の `costUsd` が正確な値である。

### Provider側残高・課金上限の確認

OpenCode公式文書に残高や `/console/budgets` の値をAPIで読み取る公開エンドポイントの記載を確認できず、実残高そのものの照会はできていない（未検証）。そのため4.20 USDを利用可能な共通予算とはみなさず、① 応答で `billing_source == "balance"`（残高払いであること）を毎回確認し、② アプリ側の独立予算（全体・Provider別・1回・回数）を常に厳密な上限として強制し、③ 実請求 `cost` を1リクエストごとに積算して上の通り精算した。

## 7. 検証結果（実Provider接続とモック/スタブ検証の区別）

| 検証対象 | 方法 | 結果 |
| --- | --- | --- |
| 実Provider接続（Kimi・Qwen・Gemini） | 実ネットワーク・OpenCode従量課金・合成画像のみ | **実施・成功**。Kimi単独スモーク（3回）と3モデル×2データセットの比較（6試行）。実請求は §6 |
| `providers.test.ts`（21件） | ローカルHTTPスタブ・実プロセスのHTTP/Abort（外部課金なし） | **21件すべて通過**。正常系3種、APIキー未設定、401（キーが本文へ混入するケースのマスク）、モデル未提供404/400、画像非対応400、レート制限429、不正JSONとZod契約違反（`clear`+`reading` 等）、タイムアウトとキャンセルの区別、Usage欠落・料金根拠なしの拒否、接続切断の結果不明、`reconcile` が再送しないこと、AI-H許諾ソース制限・改変拒否・`realSendEnabled=false`、リダイレクト302の非追跡（別サーバーへの認証ヘッダ流出0件）、非loopback平文http拒否、ペイロードハッシュ不一致時のfetch不実行、`billing_source` 不正拒否、HTTP 200の `null`/`[]` envelope拒否、Gemini直接既定URL（`/v1beta/openai`）、ログ用URLの資格情報除去、合成データ許可リスト拒否、スモークのDB未指定 `--live` 拒否（子プロセス・HTTP 0件） |
| `providers.db.test.ts`（1＋サブテスト16＝17件） | 専用DB `siso_qa08_test`・制限ロール `siso_app`・ローカルHTTPスタブ | **17件すべて通過**。実SQLでの予約・精算、APIキー未設定・401/404/400/429で予約全額返却・HTTP 1回、不正JSONが全領域 `invalid_response`（`coverage.evaluated=0`）、タイムアウト・切断・Usage欠落で予約額の保守消費と再投入時HTTP増加なし、全体/Provider/1回/回数の各予算上限と並行2Run競合でHTTP 1件のみ（アドバイザリロック下）、外部Abortで残った `send_pending` の再開で再送0・保守精算、送信直前の許諾失効でHTTP 0・予約返却、比較ランナーのZod合否とDB台帳一致・実史料枠の空保持、レビュー回帰の6群（予算0・ゼロ見積拒否／実費が予約・1回上限超過時の異常終了と実費精算・後続予約停止／送信中の史料取消・権限剥奪時の費用精算と成果抑止／モデル変更後の `send_pending` 回収で再送0／送信前Abortの全額予約返却／複数台帳インスタンス間の実行回数上限共有） |
| QA-07既存回帰 `src/evaluation/product.test.ts` | 専用DB `siso_qa07_product`・Graphile Worker・製品HTTP | **6/6通過**（既存のモック経路・HTTP API・認可・予算・校訂分離が不変であることを確認） |
| サーバー型チェック・web型チェック | `pnpm --filter @siso-den/server typecheck` / `pnpm --filter @siso-den/web typecheck` | 両方通過 |
| リポジトリ共通テスト・AI Context | `pnpm test` / `pnpm context:validate` / `pnpm context:test` | 13件通過 / 有効（29文書・11 Task） / 12件通過 |
| 実史料の外部送信 | なし（設計どおり禁止） | 0件 |

検証の内訳（Section 9の13項目）のうち、「結果不明」は接続先スタブが応答前にソケットを破棄する実挙動で確認し、「再試行時の重複送信防止」は (a) 完了・失敗Runへの再投入でHTTPが増えないこと、(b) 送信直前コミット後に残る `send_pending` から再開する場合に `reconcile` のみを行いHTTPが増えないこと、の両方で確認した。実APIでの強制タイムアウトや強制429は発生させず、ローカルスタブと隔離DBで検証した。

## 8. 独立レビュー

別サブエージェント（`reviewer`、自己報告の実測モデル: **`opencode-go/kimi-k3.1-pro`**）による静的コードレビューを実施し、指摘への対応を行った（テストの実行はレビュアー自身は行わず、修正と検証は本担当が実施）。

| 指摘（重要度） | 内容の要約 | 対応 |
| --- | --- | --- |
| スモークの `--live` でDB未指定だと予算ガードを迂回（Critical） | `pool` が無いと直接 `adapter.invoke` し、課金源の検査もしなかった | 修正。`--live` ではDB URLを必須化し、無ければネットワーク接続前に exit code 2 で拒否する。直接 `invoke` 経路を廃止し、予約・実費精算・課金源判定・実費超過判定を共通台帳へ統一。子プロセスを起動してHTTP 0件で終了する回帰テストを追加。 |
| ゼロ見積＋予算0で正の実費送信が可能（Critical） | `maxRequest=0` や予算0でも見積0の予約が通り、後から正の費用を精算できた | 修正。`reserveInTx` で見積 `<= 0`、全体/Provider予算 `<= 0`、`maxRequest <= 0`、`maxRequests <= 0` をすべて拒否する。無料モデルでも料金表が0のみの場合は既定拒否（安全側）とし、回帰テストを追加。 |
| 合成限定がファイル形式の判定だけ（Critical） | `expectedStatuses` があれば実史料にラベルを付けた任意パスも送信できた | 修正。既知の合成2データセットの `manifest.json` SHA-256許可リスト（`ALLOWED_SYNTHETIC_MANIFEST_SHA256`）を導入し、一致しないデータセットはCLI・`runComparison` の双方で拒否する（テストfixtureは明示フラグ必須）。 |
| ページ画像全体を送る（Critical内の別論点） | 領域切り抜きではなく `review-<page>.png` を送っている | **意図して維持**。QA-03/QA-04の評価契約は「枠外の注記を疑義にしない（＝周辺文脈の誤検出を測る）」ことを測るもので、切り抜きにすると枠外の注記自体が見えず比較条件が変わってしまうため。送信対象を許可リストの合成データに固定することで実史料の送信を防ぐ構成とし、判断理由を記録した。 |
| `send_pending` の早期returnでRun・予約が永久滞留（Major） | モデル・Provider変更時やManifest不整合時に何もせずreturnしていた | 修正。`budgetHooks` 経路ではどちらの場合も `settleRealAttempt` で予約を保守精算し、別ProviderのAdapterを一切呼ばずに `transfer_lost` / `input_changed` で終端する回帰テストを追加。 |
| 比較ランナーの `maxRequests` がプロセス内変数（Major） | 複数プロセス起動で上限を超え、Workerの回数とも共有されていなかった | 修正。既存 `siso.budgets` に実行カウンタ行（`<globalLabel>:count`）を置き、`reserveInTx`/`settleInTx` と同じアドバイザリロック・同一Txで予約・精算するよう統一。別インスタンス2つからの同時予約で片方だけが通る回帰テストを追加。 |
| 実費が予約額・1回上限を超えても成功確定（Major） | 事前見積のみで上限判定し、超過分もArtifact保存していた | 修正。超過時も実費は正確に `used_cents` へ精算しつつ、成果を保存せず `request_cost_exceeded` で失敗終端にし、その後の予約も残額0で止まることを回帰テストで確認。比較ランナーでも `policyRejected: request_cost_exceeded` として指標を出さない。 |
| HTTP 200の `null` envelopeで例外（Major） | `json.choices` アクセスでTypeErrorとなり、比較中断や誤精算を招く | 修正。Parse後に非nullの非配列オブジェクトかを検査し、不正envelopeは `server_error`・`ambiguous: true` の通常の失敗結果にするテストを追加。 |
| Gemini直接接続の既定URLが `/v1beta`（Major） | `/chat/completions` と連結して404になる（GoogleのOpenAI互換は `/v1beta/openai/chat/completions`） | 修正。`DIRECT_ENDPOINTS.gemini` を `https://generativelanguage.googleapis.com/v1beta/openai` に変更し、カスタム `fetchImpl` で送信URLを捕捉するテストを追加。 |
| 送信前AbortでHTTP未送信なのに予約全額を消費扱い（Major） | 予約コミット後の `throwIfAborted` で `send_pending` が残り、再開時に `lost` 扱いで課金扱いになっていた | 修正。実Provider経路でHTTP呼出し前のAbortを検知したら、Attemptを `send_denied`・予約全額返却・Run `cancelled` として終了するテストを追加。送信中（`call` 実行後）のAbortは従来どおり `send_pending` を保持して再開時の照合に委ねる。 |
| ログの `baseUrl`・スモークのページ対応・未使用import（Minor/Nitpick） | 設定ミスでBase URLの資格情報やクエリをログへ出す懸念、ページ順仮定の画像選択 | 修正。`safeBaseUrlForLog` でプロトコル・ホスト・パスのみに落とす関数を追加し、スモークは `pageNumbers` から該当ページの画像を選ぶよう変更。未使用importも削除。 |
| 競合・異常系テストの不足（Minor） | 実Provider応答中の取消・最終確定直前の権限剥奪のテストが無かった | 追加。HTTP応答待機中に `runs.status` を `cancelled`、または `auth_user.stopped` を `true` に更新するDBテストを追加し、費用は精算されつつ成果Artifactが0件であることを確認した。 |

## 9. 再現手順

1. **環境変数の設定**（`.env` を使う場合やシェルの環境変数）。モデルIDは必ず自分で指定する（例: `kimi-k3.1-pro` / `qwen3.8-flash` / `gemini-3.5-flash-lite` またはカタログで `image/png` 対応を確認したモデル）。OpenCode従量課金を使う場合は `SISO_EVALUATION_USE_OPENCODE=true` と `OPENCODE_API_KEY`（または `SISO_EVALUATION_OPENCODE_TOKEN_HELPER=true`）。予算上限は **必ず小さめに明示設定** する（例: 全体0.50・Provider別0.25・1回0.10・回数30）。指定しなければ0円で何も送信されない。
2. **ドライラン（課金なし・モデル送信なし。カタログ照会のみ）**:
   ```powershell
   node --env-file-if-exists=.env apps/server/scripts/ocr-qa-08-compare.ts --kinds moonshot,qwen,gemini --datasets .data/ocr-qa-04
   node --env-file-if-exists=.env apps/server/scripts/ocr-qa-08-smoke.ts --kind moonshot
   ```
   ドライランの `catalogChecks` で、指定モデルがカタログに存在し `supportsImageInput: true` となっているかを確認する（`catalogChecks` はOpenCode経路かつキー取得可能な場合に表示）。
3. **Kimiの合成画像1枚スモーク（`--live` を付けた場合のみ送信）**: `siso.budgets` 台帳を置く専用PostgreSQLを用意し `--db-url` で渡す。
   ```powershell
   node --env-file-if-exists=.env apps/server/scripts/ocr-qa-08-smoke.ts --kind moonshot --live --db-url $env:SISO_QA08_DATABASE_URL --out .data/ocr-qa-08-kimi-smoke.json
   ```
4. **マルチモデル比較**: `--allow-live` と `--db-url` が必須。QA-03系に正解ラベルを入れる場合は、§5のように `SAMPLES` との一致を検証して `expectedStatuses` 入りの `structure.json` と再計算した `manifest.json` を別ディレクトリに作る。
   ```powershell
   node --env-file-if-exists=.env apps/server/scripts/ocr-qa-08-compare.ts --allow-live --kinds moonshot,qwen,gemini --datasets .data/ocr-qa-08-qa03-labeled,.data/ocr-qa-04 --trials 1 --db-url $env:SISO_QA08_DATABASE_URL --out .data/ocr-qa-08-comparison.json
   ```
5. **Worker製品経路で実Providerを使う場合**: Worker環境で `SISO_EVALUATION_PROVIDER`（例: `moonshot`）、`SISO_EVALUATION_REAL_SEND_ENABLED=true`、`SISO_EVALUATION_ALLOWED_SOURCE_IDS`（許諾済みの合成史料IDのみ）と各種予算・モデル・キーを設定して起動する。未設定の項目が1つでもあれば `maySend` が拒否して外部送信0件となる。
6. **自動テスト**:
   - 非DB: `cd apps/server && node --test src/evaluation/providers/providers.test.ts`
   - DB付き: 空の `siso_qa08` 始まりのローカルDBを用意し `SISO_QA08_DB_URL` に管理者URLを設定して `node --test src/evaluation/providers/providers.db.test.ts` を実行（未設定時はskip）。

## 10. 未検証事項・残存リスク

1. **Provider直接契約APIとの未接続**: `api.moonshot.ai`・DashScope・`generativelanguage.googleapis.com` 直接への実通信・直接課金・直接のRequest IDヘッダ（`msh-request-id` 等）・Geminiネイティブ形式・DashScopeの `X-DashScope-WorkSpace` は未検証。Gemini直接接続の既定URLはOpenAI互換の正しいパス（`/v1beta/openai`）に修正済みだが、実接続の確認はOpenCode経由でのみ行っている。
2. **OpenCodeの残高・課金上限APIとGo枠**: 実残高・支出上限をAPIで読めていない。OpenCode Go定額枠を消費した場合の `billing_source` の値（`"go"` 等の文字列）は未実測（非`balance`を拒否するガードの挙動自体はスタブで検証済み）。アカウントの実残高はOpenCode ConsoleのBilling画面での人間確認を併用する。
3. **セント丸めによる台帳精度**: 実請求額が小数ミリドルのため、`cost_cents` / `used_cents` は切り上げで保守的に多く記録される（今回 $0.1389 の実費に対し台帳20セント）。多数回の小額呼出しでは上限に早く達する方向（安全側）に働く。正確なUSD総額は `attempts.result` の `costUsd` または比較JSONの合計値を参照する。残った予約が人の操作を待つ状態は現状の設計では発生しにくいが、プロセス強制終了後に外部到達自体が不明なものは保守精算で回収するため、プロバイダ側で未課金だった場合でも台帳上は予約額が消費される（過小計上はしないが過大計上は起こりうる）。また、予約後の許諾拒否でHTTP送信が0回でも実行カウンタ行の `used_cents` は1加算される（上限を厳守する安全側カウント）。実行カウンタ行は `qa08:budget:global` 系列のラベルを共有する経路間でのみ合計が共有されるため、Workerと比較で同一の上限・カウンタを共有させたい場合は同じDBと既定ラベルを使うこと。
4. **結果不明時の結果本文の回収不可**: OpenCode/OpenAI Chat互換では完了応答をIDで再取得できない（実測404）ため、HTTP応答を受け取る前にWorkerプロセスが強制終了すると、リモートで課金済みの評価本文を回収せずに `transfer_lost` へ終端する。`reconcile` による無再送で二重送信は防ぐが、成果の回復性は失われる（運用上は再評価を新Runとして起動する必要がある）。
5. **AI-Hの送信許諾の永続台帳**: `SISO_EVALUATION_ALLOWED_SOURCE_IDS` は環境変数による静的な許可リストであり、史料ごと・版ごと・送信先ごとの権利版・許諾期限を管理する永続的な権利台帳（QA-07の未達条件）は今回も未実装。Workerの許可リストには必ず許諾済みの合成史料IDだけを設定すること。OpenCode経由では「OpenCode＋最終モデル提供元」の2段階の送信先を利用者が許諾する必要がある。
6. **モデル比較の統計的限界**: 各データセット1試行ずつの小規模合成標本であり、温度指定も省略したためモデル既定値で実行した。`variant` の検出がKimi・Qwenともに失敗したこと、`gemini-3.5-flash-lite` が注混入を検出できなかったことはこの条件の実測値であり、他モデル・他プロンプト版・反復試行での優劣は未検証。`evidence` の文字数や有無は計測したが、根拠の記述内容が画像に忠実かの人間校合は未実施。実史料での検出品質は測定していない（QA-05の許諾範囲・目的が異なるため送信していない）。
7. **機密情報の取り扱いに関する注意**: 調査段階でOpenCodeのローカルDBを確認した際に、OAuthの `access`/`refresh` トークン文字列の一部がClaude Codeのローカルツール出力に表示された。リポジトリやGit差分・ログファイル・`.env` には一切書き込んでいないことを確認済みだが、安全側の運用としてOpenCode側での再ログイン（トークンのローテーション）を推奨する。
