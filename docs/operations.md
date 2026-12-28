# 開発・運用ガイド

## ローカル起動

Node.js 24.x、pnpm 12.29.0、Docker Composeを使用します。コマンドはリポジトリ直下で実行します。

1. `pnpm install --frozen-lockfile` を実行します。
2. `docker compose -f compose.siso.yaml up -d --wait` で製品用PostgreSQLを起動します。接続先は `127.0.0.1:55433`、DBは `siso` です。初期化SQLは空のボリュームで適用されます。PoCのrestoreプロファイルも既定で55433を使います。
3. `pnpm --filter @siso-den/server exec drizzle-kit migrate --config=drizzle.config.ts` をマイグレーション用接続で実行します。続けて同じDBに `c2-transfer.sql`、`permissions.sql` をこの順に適用します。どちらも `apps/server/src/db/` にあります。ホストの `psql` を使い、接続は環境またはサービス設定で指定し、ファイルごとに `psql -v ON_ERROR_STOP=1 -f <ファイル>` を実行します。Drizzle CLIには必要な接続設定をシェルから渡してください。
4. ルートの `.env` に下表のWeb設定を記入し、`pnpm dev` を起動します。DB接続はアプリ用ロールに切り替えます。画面は `http://127.0.0.1:5173/`、ログインは `/login`、疎通確認は `/api/health` です。
5. 原典・OCRを使う場合は、WebとWorkerの両方が読み書きできる原典保存先を用意します。NDLOCR-Lite 2.0.0・lxml・pypdfium2を含むPython環境を用意し、`pnpm xsd:fetch` で固定版ALTO 4.4・XLinkのXSDを取得します。
6. 別ターミナルで `pnpm worker:ocr` を起動します。この起動名でOCR・評価・翻訳のTaskをまとめて登録します。スクリプトにはTypeScriptパラメータプロパティ読み込み用に `--experimental-transform-types` を付与しています。`.env` の `SISO_DATABASE_URL` が最小権限の `siso_app` しか指さず `SISO_WORKER_DATABASE_URL` を設定していない場合、Graphile本体の接続が `graphile_worker` スキーマの権限不足で起動できません。その場合は `SISO_WORKER_DATABASE_URL` に Graphile 実行権限を持つロール（例: ローカルの `siso_migrator`）を、`SISO_WORKER_TASK_DATABASE_URL` に `siso_app` の接続URLを設定し、Graphileスキーマと `register-ocr-job.sql` 等を事前適用済みのうえ `SISO_WORKER_APPLY_MIGRATIONS=false` で起動してください。なお `init.sql` で初期化した既存DBは `drizzle.__drizzle_migrations` が空なので `drizzle-kit migrate` で全マイグレーションを再適用しようとして失敗します。`0004` のような列追加のみの変更は、対象DDLを `siso` テーブル所有者で直接適用するか、マイグレーション履歴の整備を行ってください。

## Graphile Workerと既存DBの更新

起動口は `apps/server/src/worker/index.ts` です。`ocr:run`、`ocr:evaluate`、`c2:transfer`、`translation:run` を実行し、`c2:reap-leases` と `translation:recover` を毎分、固定のJobキーでスケジュールします。

既定ではGraphile接続でGraphileのマイグレーションを適用し、Task用接続で `register-ocr-job.sql`、`register-c2-job.sql` を実行します。権限を分けて運用する場合は、事前にGraphile 0.18.1のスキーマを用意し、関数の所有・作成権限、`siso` オブジェクトとGraphileの `add_job`・回収対象テーブルに必要な権限を持つロールで次を適用します。その後、`SISO_WORKER_APPLY_MIGRATIONS=false` で起動します。

```sh
psql -v ON_ERROR_STOP=1 -f apps/server/src/db/register-ocr-job.sql
psql -v ON_ERROR_STOP=1 -f apps/server/src/db/register-c2-job.sql
```

SQLは `graphile_worker` を直接参照します。カスタムの `SISO_WORKER_SCHEMA` を指定する場合の製品SQLとの組合せは未確認です。とくに翻訳回収はGraphile 0.18.1の内部テーブルを参照するため、バージョン更新時は回収条件も確認してください。

既存DBが旧WorkerのSQLを保持している場合は、翻訳を受け付ける前に最新版の `register-ocr-job.sql` を再適用します。`siso.register_translation_job(uuid)` と `siso.exhausted_translation_runs(uuid)` が必要です。自動適用を無効にしている環境では手動適用してください。SQLは単一トランザクションで関数を追加・置換し、PUBLICから実行権限を剥奪して `siso_app` に付与します。既存データやキューを初期化する処理はありません。事前に接続先DB・ロール・関数所有者を確認し、失敗時はSQLエラーとロールバックを確認します。

## Docker・本番Web

```sh
docker build -t siso-den:web .
docker run --rm --name siso-den-web --env-file <本番Web設定ファイル> -p 3000:3000 --mount type=bind,source=<ホストの原典ディレクトリ>,target=/data/siso siso-den:web
```

例ではコンテナ内の `SISO_STORAGE_ROOT=/data/siso` を設定し、実行ユーザー `node` に必要なファイル権限を与えます。DB URLにはコンテナから到達できるホスト、認証Originにはブラウザからアクセスする公開Originを設定します。製品ComposeはDB用です。DockerfileはWeb/APIの成果物のみを配布するため、Workerはソース・依存パッケージ・Python環境・XSDを備えた別サービスとして実行します。同じDBと原典データにアクセスできるようにしてください。

### 史料登録と原典PDF

- Web/API側で、PDFのページ数検証とPNGプレビューに既存のPythonとPDFiumを使います。Webイメージはこの描画環境を同梱します。別のランタイムでビルド成果物を配布する場合は、`SISO_OCR_REPO_ROOT` に `lib/ocr_pipeline.py` と `lib/ocr_alto.py` が配置されたルート、`SISO_OCR_PYTHON` に pypdfium2・Pillow・lxml を使える実行ファイルを指定します。手動OCRには別途Workerとジョブ登録関数が必要です。
- 上限は既定でPDF本体512 MiB、multipart全体は追加64 KiBまでです。`SISO_ORIGINAL_MAX_BYTES` に正の整数を指定すると、サーバー側の上限を引き下げられます。リバースプロキシにも上限とタイムアウトを設定します。Web/APIはmultipartをメモリ上で解析するため、同時アップロード数に応じたメモリを確保してください。
- 史料と初版は一つのDBトランザクションで作成します。原典は `SISO_STORAGE_ROOT/staging` に保存し、PDF検証とSHA-256照合の後、`originals` へハードリンクで公開します。両ディレクトリは同じファイルシステムに置いてください。同じ史料の同じ版への同一SHA-256は `409 duplicate` です。
- 登録画面は同じ再試行キーで史料の二重作成を防ぎ、同じPDFの再送で重複を受け取った場合は詳細に進みます。再試行キーは画面を開いている間保持します。画面を閉じた後は史料一覧で登録結果を確認し、登録済みの史料には詳細画面の「原典PDFを追加」を使います。
- DBロールバック時は公開済みファイルを照合して補償削除します。DBに再接続できず確定結果が不明な場合やプロセスが強制終了した場合は、原典の削除前に `siso.original_files` のUUIDとストレージを照合してください。稼働中のアップロードと取り違えないよう、照合は書き込みを止めた状態で行います。
- 検証は空の専用PostgreSQLと合成PDFを使います。メジャーなブラウザのうち既定はEdgeです。`SISO_REGISTRATION_TEST_DB_URL` に `siso_registration_test` で始まる空のDBを指定し、`node --test apps/server/src/storage/source-registration.test.mjs` を実行します。
- OCR実行状態の復元・二重Run防止・実ページ進捗・取消/失敗/結果不明の表示は、隔離DB・合成データ・実NDLOCR-Lite（CPU）・実ブラウザで `node --test apps/server/src/runs/ocr-lifecycle.test.mjs` によって検証します。`SISO_OCR_LIFECYCLE_TEST_DB_URL` に `siso_ocr_lifecycle_test` で始まるlocalhostの空DB（管理者権限の接続URL）を指定します。テスト内でマイグレーションと権限SQLを適用し、DBロール `siso_app` のパスワードがローカル検証値（`local-registration-app`）と一致する環境を前提とします。進捗の実績列（`progress_current`・`progress_total`）を既存DBへ追加するには `0004` のマイグレーションを適用してください。既存の `runs` テーブルへの列追加であり、`permissions.sql` の権限定義変更はありません。
- Vite開発サーバー経由で `Content-Length` なしの上限超過ストリームを送ると、開発環境の中継プロキシで413ではなく500が断続的に返る問題がありました。原因・実測・セキュリティ影響は[原典PDFアップロードの413/500問題 原因調査記録](original-upload-413-investigation.md)を参照してください。このケースはVite開発プロキシを通さない直接起動の本番 `node-server` に対して検証します。`pnpm --filter @siso-den/web build` の後、`SISO_SIZE_LIMIT_TEST_DB_URL` に `siso_size_limit_test` で始まる空のDBを指定し、`node --test apps/server/src/storage/source-size-limit.test.mjs` を実行してください（このテストはソースコードのビルドを自動では行いません）。
- 前段にCaddy（v2.11.9、`request_body.max_size` 未設定の標準 `reverse_proxy`）を置いた場合の実測では、`Content-Length` なしの超過ストリームに対し約半数が413ではなく502（約6秒待機、ログに `connection reset by peer`）となりました（`Content-Length` 付きの5回はすべて413で、DB登録は0件のまま）。Caddyを使う構成では、前段のサイズ上限設定（`max_size` 等。chunkedに対する拒否挙動は要別途検証）を本番適用前に確認してください。詳細は[原因調査記録](original-upload-413-investigation.md)を参照。

ホスト起動では `pnpm --filter @siso-den/web build` の後、環境変数を起動環境に渡して `pnpm --filter @siso-den/web start` を実行します。ルートの `pnpm build` / `pnpm start` は旧Nuxt試作品用です。このガイドの内容はDockerfileとパッケージ設定に基づく手順です。本番ホストでのデプロイは未確認です。

## ログと異常終了

Webコンテナは `docker logs siso-den-web`、DBは `docker compose -f compose.siso.yaml logs postgres`、Workerは起動した端末またはサービスの標準出力・標準エラーを確認します。Worker起動ログのTask表示は一部のみです。登録一覧は起動コードの `taskList` を参照してください。

Run IDを起点にRun・Attempt・ArtifactとGraphile Jobを確認します。ジョブが登録されない場合は適用済みの関数と権限、実行待ちではWorkerの稼働とDB接続、失敗時はAttemptの結果と予算台帳を照合します。翻訳が `running` のままならGraphileの試行回数・ロック、回収Taskの実行、回収関数の適用を確認します。強制終了直後はGraphileによるロック解除を待つ場合があります。

## 環境変数

値は配布用の秘密管理またはローカルの `.env` で設定します。未指定の値を「なし」と記します。製品の `pnpm dev` と `pnpm worker:ocr` はルートの `.env` を読みます。各起動系の使用先を下表に示します。

| 変数 | 必須性・既定 | 用途・使用先 |
| --- | --- | --- |
| `SISO_DATABASE_URL` | 製品Webで必須・なし | Web API・認証DB。Worker接続のフォールバック。Drizzle CLIは未指定時にローカルの移行ロール用URL |
| `SISO_AUTH_ORIGIN`、`SISO_AUTH_SECRET` | 製品Webで必須・なし | Better Authの公開Originと秘密鍵（32文字以上） |
| `SISO_INITIAL_OWNER_USERNAME`、`SISO_INITIAL_OWNER_PASSWORD` | 初回owner作成時・なし | Web起動時の初期アカウント（パスワード15文字以上） |
| `SISO_STORAGE_ROOT` | Worker・原典機能で必須・なし | 原典の保存・配信・処理。Web/Workerで同一データを参照 |
| `SISO_WORKER_DATABASE_URL` | 任意・`SISO_DATABASE_URL` | Graphile接続、スキーマ準備とジョブ実行 |
| `SISO_WORKER_TASK_DATABASE_URL` | 任意・Graphile接続と同じ | Taskの業務SQLと起動時の関数適用 |
| `SISO_WORKER_SCHEMA`、`SISO_WORKER_CONCURRENCY` | 任意・`graphile_worker`、`1` | Graphileのスキーマと並列数 |
| `SISO_WORKER_APPLY_MIGRATIONS` | 任意・有効 | Worker起動時のGraphile・関数SQLの適用。文字列 `false` で無効 |
| `SISO_OCR_PYTHON` | 任意・`.data/ocr-env` のPython、なければ `python` | OCRのPython実行ファイル |
| `SISO_OCR_DEVICE`、`SISO_OCR_PAGE_TIMEOUT_MS` | 任意・`auto`、180000 | Workerの `auto` / `cpu` / `cuda`、ページ単位の制限時間（ミリ秒） |
| `SISO_ALTO_XSD`、`SISO_XLINK_XSD` | 任意・`.data/xsd/alto-4-4.xsd`、`.data/xsd/xlink.xsd` | Workerのスキーマ検証 |
| `SISO_TRANSLATION_MOCK_ENABLED` | 検証時に `true`・無効 | WebとWorkerの翻訳モックを有効化 |
| `SISO_TRANSLATION_PROVIDER` | `local_mock`・`local_mock` | 翻訳Adapterの選択。同じ値をWebとWorkerで使用。他の値は拒否 |
| `SISO_TRANSLATION_MOCK_BUDGET_ID` | 翻訳モック実行時必須・なし | Workerの専用予算UUID。行のラベルは `translation:mock:budget` |
| `SISO_EVALUATION_MOCK_ENABLED`、`SISO_EVALUATION_MOCK_COST_CENTS` | 任意・無効、1 | C1評価モックの有効化（`true`）と模擬費用 |
| `SISO_C1_EVALUATION_BUDGET_ID` | C1評価受付に必須・なし | C1評価APIが参照する予算行UUID。行のラベルは `c1:evaluation:budget` |
| `SISO_C2_TRANSFER_BUDGET_ID` | 任意・なし | C2の予算行UUIDの指定。対象行のラベルは `c2:transfer:budget` |
| `SISO_C2_LOCAL_STUB_URL` | C2実行時必須・なし | C2 Workerの接続先。明示ポート付きの `http://127.0.0.1:<port>` |
| `SISO_C2_REAL_PROVIDER_ENABLED` | 任意・未設定 | C2 Workerの拒否条件。未設定、空、`false`（大小文字不問）、`0` 以外はFail-Closed |
| `HOST`、`PORT`、`BETTER_AUTH_TELEMETRY` | Dockerイメージ既定は `0.0.0.0`、3000、`false` | Webコンテナの待受とテレメトリー設定 |

翻訳検証に使う予算行と権利版は管理者が事前に用意します。[AI現代語訳](ai-translation.md)

QA08のProvider試験専用の設定例は `.env.example`、実際の読込と既定値は設定モジュールを参照してください。製品C1 Workerはローカルモック固定、C2はローカルstub固定です。翻訳はProviderのキーを読みません。[設定例](../.env.example) · [QA08設定](../apps/server/src/evaluation/providers/config.ts)

QA08の各Providerの接頭辞は `MOONSHOT`、`DASHSCOPE`、`GEMINI` です。

| 変数 | QA08での用途・既定 |
| --- | --- |
| `<接頭辞>_API_KEY`、`<接頭辞>_MODEL` | 接続時の認証・モデル。既定なし。OpenCodeモードでは共通キーまたはトークンヘルパーで認証可能 |
| `<接頭辞>_BASE_URL`、`DASHSCOPE_WORKSPACE_ID` | 任意。接続先はProviderまたはOpenCodeの設定済みURL、Workspace IDは既定なし |
| `<接頭辞>_MAX_OUTPUT_TOKENS`、`<接頭辞>_TEMPERATURE` | 任意。4096トークン、温度の既定なし |
| `<接頭辞>_PRICE_INPUT_USD`、`<接頭辞>_PRICE_OUTPUT_USD`、`SISO_QA08_PRICING_VERSION` | 100万トークンあたりの単価は双方が必要（既定なし）。単価表の版は `manual-env-v1` |
| `<接頭辞>_BUDGET_USD`、`SISO_QA08_TOTAL_BUDGET_USD` | Provider別・全体の上限。未指定なら両方0 USD |
| `SISO_QA08_MAX_REQUEST_USD`、`SISO_QA08_MAX_REQUESTS` | 任意。1リクエスト1 USD、最大20リクエスト |
| `SISO_QA08_TIMEOUT_MS`、`SISO_QA08_JSON_OBJECT_MODE` | 任意。60000ミリ秒、JSON object modeは無効 |
| `SISO_EVALUATION_USE_OPENCODE`、`OPENCODE_API_KEY` | OpenCodeモードは無効が既定。共通キーの既定なし |
| `SISO_EVALUATION_OPENCODE_TOKEN_HELPER`、`SISO_OPENCODE_HELPER_PATH` | OpenCodeモードの任意設定。明示有効化、またはキー未設定かつ既定実行ファイルが存在する場合に利用。既定パスは設定モジュール参照 |
| `SISO_QA07_DB_URL`、`SISO_QA07_BROWSER`、`SISO_QA08_DB_URL` | テスト専用。接続URLは既定なし。QA07のブラウザ検証は `1` で有効 |

PoC用DB・認証には `SISO_POC_DATABASE_URL`、`SISO_POC_AUTH_ORIGIN`、`SISO_POC_AUTH_SECRET` が必要です（既定なし）。`SISO_POC_STORAGE_ROOT` はPoC原典保存時、`SISO_POC_INITIAL_OWNER_USERNAME` と `SISO_POC_INITIAL_OWNER_PASSWORD` はPoC初回owner作成時に設定します。[PoC記録](phase-1-poc.md) · [テスト専用変数](../test/README.md)
