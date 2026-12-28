# 思想往来

siso-den（思想往来）は、史料の原典を保存し、OCR結果を人が確認・校訂して、正式な本文とその来歴を管理するためのアプリケーションです。

- **史料・原典管理**。認証とロールに基づく閲覧制御、PDF・画像の登録、原典プレビュー。
- **OCR・校訂**。NDLOCR-LiteによるローカルOCR、Raw XML・ALTOの保存、校訂履歴、正式採用と本文の版管理。
- **AI支援**。OCR評価のローカルモック、C2のローカルstubによる送信手順の検証、採用本文・草稿の段落単位の現代語訳モック。任意の史料の翻訳、翻訳用実Provider接続、用語解説は今後の工程です。

## 構成と参加

Vue 3・Viteの画面とNitro APIを同じWebプロセスから配信します。Better Authでセッションを管理し、PostgreSQL 17に史料・本文版・Run・Attempt・Artifactを保存します。DBスキーマとマイグレーションにはDrizzleを使います。原典ファイルはストレージ領域に保存し、別プロセスのGraphile WorkerがDBのジョブを処理します。

| 場所 | 内容 |
| --- | --- |
| `apps/web` | Vue画面・Vite/Nitroの起動設定 |
| `apps/server/src` | API・認証・DB・Worker |
| `packages/shared` | 共通DTO・バリデーション |
| `test`、`apps/server/tests-c2` | 製品の検証スクリプト・C2テスト |
| `apps/server/poc`、`docs` | PoC実装、設計・検証・運用資料 |
| `lib` | OCRのPython処理と旧試作品のバッチ |

開発参加時は、開発・DB・Dockerの起動手順とテストの前提を確認してください。[開発・運用ガイド](docs/operations.md) · [テスト手順](test/README.md)

開発順はロードマップ、過去の技術検証はPoC記録を参照してください。[開発ロードマップ](docs/roadmap-development.md) · [第1期基盤PoC](docs/phase-1-poc.md)

Node.js 24.x と pnpm 12.29.0 を使用します。リポジトリ直下で `pnpm install` の後に `pnpm dev` を実行すると、Vue SPAとNitro APIが一緒に起動し、ブラウザで [開発画面](http://127.0.0.1:5173/) が開きます。ログイン画面は `/login`、Nitroの疎通確認は [`/api/health`](http://127.0.0.1:5173/api/health) です。

史料閲覧には、ローカルの PostgreSQL と認証の設定が必要です。リポジトリ直下の `.env` に `SISO_DATABASE_URL`（アプリ用ロール）、`SISO_AUTH_ORIGIN=http://127.0.0.1:5173`、32文字以上の `SISO_AUTH_SECRET` を設定してください。空のDBで起動する場合は、マイグレーションと権限を適用した上で `SISO_INITIAL_OWNER_USERNAME` と15文字以上の `SISO_INITIAL_OWNER_PASSWORD` も設定します。原典ファイルの保存・配信には `SISO_STORAGE_ROOT` を設定します。

オーナーは `/sources` の「新規史料登録」で、史料名と任意の書誌情報、512 MiB以下の原典PDFを確認して保存できます。史料は研究者とオーナーが閲覧できます。詳細画面で原典をプレビューし、必要なときに「OCR実行設定」から手動で実行します。PDF保存だけが失敗した場合は、同じ画面で再試行するか、登録済みの史料から「原典PDFを追加」を開きます。

## 機能4（OCR）の製品APIとWorker

詳細設計（`docs/design/vertical-slice-detailed-design.md` §3.4・§4）に基づき、OCRの手動Run作成・取得・取消APIと Graphile Worker の `ocr:run` Task を実装しています。外部AI送信や課金は行わず、原典はローカルのNDLOCR-Liteだけに入力します。

- API
  - `POST /api/sources/:id/runs`: `{ kind: "ocr", inputVersion, originalFileId, pageFrom?, pageTo? }`（researcher/owner かつ当該史料を閲覧可能）。`pageFrom`/`pageTo` はPDFで両方セットで指定し、省略時は全ページ、画像では省略または `1` を指定します。Run作成とJob登録は同一トランザクションで、`siso.register_ocr_job`（SECURITY DEFINER）経由でのみ `add_job` を呼びます。同じ原典・入力版・ページ範囲の `pending`/`running` Run が既に存在する場合は、トランザクションアドバイザリロックの下で既存RunをHTTP 200で返し、二重Run・二重Jobを作りません（新規作成時は201。`succeeded`/`failed`/`cancelled` などの終端後の再実行は別Runとして受け付けます）。
  - `GET /api/sources/:id/runs?originalFileId=&version=`: 史料のOCR Run一覧（Runを正本とし、attempts要約・安全な失敗理由コード `failureCode`・紐づく `ocr_raw`/`ocr_alto` のID・`hasArtifacts` を返す。閲覧認可付き）。史料詳細画面の状態復元に使用します。
  - `GET /api/runs/:id`: Runと試行（attempts）の要約を返します。画面は `pending`/`running` の間だけ1.5秒間隔でこのAPIを取得し、終端・原典切替・画面離脱で停止します。
  - OCR進捗: `siso.runs.progress_current` / `progress_total`（マイグレーション `0004`、NULL許可）に、対象ページ数とバッチ内の検証完了ページ数を記録します。`runDto` では `progressCurrent` / `progressTotal` として返し、画面の進捗表示（`N / 全ページ ページ` のプログレス表示）はこの実績値のみを使います。
  - 結果不明（`unknown`）: 自動での再送や状態照合なしの新規Run作成は行いません。画面には再実行ボタンを表示しますが、1回目の押下では確認案内を出すだけで、利用者が既存Runと保存済み成果物を確認し「確認して新しいRunを実行」を押した場合にだけ別の新規Runを作成します（過去のRun・成果物は保持）。
  - `POST /api/runs/:id/cancel`: Run作成者本人またはowner（かつ閲覧可能）が取消できます。`pending`/`running` のみ `cancelled` になり、既に `cancelled` なら冪等、他の終端状態なら409です。
  - `GET /api/sources/:id/artifacts?version=&kind=`: OCR成果を閲覧権限の範囲で返します。正式採用は下記「機能5」を参照してください。
- Python、XSD、DBの準備とWorkerの起動・環境変数は運用ガイドに記載しています。[開発・運用ガイド](docs/operations.md)
- 取消と停止の扱い: 利用者の取消は `runs.status` を `cancelled` にしたうえで子プロセスツリーへ停止信号を伝え、成果は作りません（LinuxはプロセスグループへSIGTERM→SIGKILL、Windowsは `taskkill /T /F`）。一方、Worker停止（SIGTERM等）による中断では Run を `cancelled` にせず、Graphile Worker の再試行に委譲します。

## 機能5（OCR成果物の確認・校訂・正式採用）

設計は詳細設計の §3.7 と機能5詳細設計（`docs/design/feature-5-detailed-design.md`、Wiki: https://outline-wiki.pitamai.com/doc/5ocr-3qoWI0NT6H ）に従います。

- 原典（`ocr_raw`）とALTO正本（`ocr_alto`）の内容は変更しません。DBロール `siso_app` の `artifacts` UPDATE権限も `adopted` 列のみに制限しています。
- 校訂は「保存する」操作のたびに新しい `kind='ocr_revised'` の Artifact（`origin='human'`・`run_id=NULL`・`parent_artifact_id`・`edited_by`）を全文スナップショットとして INSERT します。過去の校訂版やOCR成果は上書きされず、保存本文に NFC/NFKC や改行・空白の正規化は行いません。
- 1つの基礎 `ocr_alto` に対する校訂の系列は1本（`editorial_series` が最新の校訂版IDを保持）で、同時編集は `baseVersionId` 不一致を409（`REVISION_CONFLICT`）で拒否し、自動マージしません。
- 正式採用（`POST /api/artifacts/:id/adopt`）は既存の版を上書きせず、`source_revisions` に新版（`version+1`）を作成して `current_version` を進め、採用履歴 `artifact_adoptions`（`artifact_id UNIQUE`）と対象校訂版の `adopted=true` を同一トランザクションで確定します。同じ校訂版の二重採用は409（`ALREADY_ADOPTED`）、版の進行と競合した場合は409（`VERSION_CONFLICT`）です。
- API: `GET /api/sources/:id/artifacts`（一覧・要約拡張）、`GET /api/artifacts/:id`（詳細と系列の履歴）、`POST /api/artifacts/:id/revisions`（校訂保存）、`POST /api/artifacts/:id/adopt`（正式採用）、`GET /api/sources/:id/originals/:fileId/preview?page=<N>`（PDFページのPNG描画・画像原典のPNG/JPEG/WebP配信。配信前にSHA-256を検証し `private, no-store`）。閲覧は史料の `visibility` に従い、校訂保存と採用は researcher/owner かつ閲覧可能な場合のみ（サーバー側で実施）。APIのJSONには編者・採用者の内部IDやユーザー名を出さず、`origin`・日時・`adopted`・`isOwn` を返します。
- 画面: 既存の `/sources`（史料を読む）画面の「OCR結果の確認・校訂」リンクから `/ocr-review?id=<史料ID>` に入ります（サイドバーには追加しません）。原典画像・OCR基礎結果・生XML/ALTOの切り替え表示、編集欄、2件比較、履歴からの参照、採用の確認パネルを備えています。トースト通知は使わず、保存・採用の状態を操作箇所の近くに表示します。
- **マイグレーション適用時の注意**: 既存DBに `0002` のマイグレーション（`artifacts` の3列追加・`editorial_series`・`artifact_adoptions` 作成）を適用したら、**必ず `apps/server/src/db/permissions.sql` を再適用**してください（`artifacts` の全体UPDATE権限のREVOKEと新規テーブルのGRANTが含まれます）。
- 製品E2Eスクリプトはリポジトリ直下の `test/` ディレクトリにまとめています（実行方法と前提は `test/README.md` を参照）。

## AI現代語訳

`/ocr-review?id=<史料ID>` の「AI現代語訳」から、正式採用本文または保存済みの校訂草稿の段落を選び、結果を履歴で確認できます。翻訳DTOは共通Provider Adapter契約に接続し、実行先は翻訳許諾と予算枠を確認したローカルモックに限定しています。[AI現代語訳の実装・API](docs/ai-translation.md)

## Phase C2（外部送信安全基盤：ローカルstub専用・実Provider通信禁止）

C1の `POST /api/sources/:id/evaluation-runs`・`ocr:evaluate` Task・`ocr_evaluate` Run kind・ローカルモックWorkerは変更していません。C2は専用の経路を使います。

- API: `POST /api/sources/:id/evaluation-previews`（Preview発行・15分TTL・strict入力）、`GET /api/evaluation-previews/:id`（本人のみ・`consumedRunId`照合）、`POST /api/evaluation-previews/:id/confirm`（bodyは `previewDigest` と `consentAccepted: true` のみ・任意で `Idempotency-Key` ヘッダー）。管理は `POST /api/rights-revisions`・`POST /api/provider-profiles`（ともにowner限定・新Revision追記）と `GET` 一覧。Run詳細・評価履歴・成果詳細・取消は既存APIをC2 Run kind `ocr_ai_transfer` も読めるようにして再利用しています（`attempt.result` の非公開は維持）。画面は `/ocr-review` の「C2 外部送信のPreview・同意」パネルです。
- DBスキーマ: 新規8表＋`siso.budgets.uncertain_cents`（残高の正本は `siso.budgets` の `used_cents`・`reserved_cents`・`uncertain_cents`・`limit_cents`）。`evaluation_previews` への直接UPDATE/DELETEはREVOKEされ、`SECURITY DEFINER` の `siso.consume_preview()` のEXECUTEのみに限定されています。データ投入後のロールバックはDROP/DELETEを行わずforward-onlyです。
- マイグレーション・権限の適用順序: `drizzle-kit migrate` → `src/db/c2-transfer.sql` → `src/db/permissions.sql` → Graphileスキーマ適用 → `register-ocr-job.sql`・`register-c2-job.sql`（C2ジョブ登録関数はWorker起動時にも自動適用されます）。
- 予算行とローカルstubを準備します。実Provider有効化の要求や無効な接続先は拒否します。認証ヘッダーには固定ダミー値を使います。[環境変数と起動手順](docs/operations.md)
- Lease・並行実行・定期回収: 送信前AttemptのINSERTを行った実行だけがそのAttemptの送信オーナーとなり、他Workerが所有する `send_pending`／`dispatch_started` の有効leaseには触れず共有予約も解放しません（予約を0円解放するのは未送信が確定した場合のみ。`dispatch_started` 以降のlease失効は `unknown`＋`uncertain` 保守確保です）。実効leaseはHTTPタイムアウト＋5秒を下限とします。`inFlight` を検知した `c2:transfer` は lease 残存時間後の確認ジョブを `jobKey=c2-transfer-followup:<runId>` でRunごと1件に集約して登録し、Graphileの既存cron（`crontab` の `c2:reap-leases`、1分ごと・`jobKey=c2-reap-leases`）が期限切れAttemptを定期的に回収します（ともにHTTP再送はしません）。
- 成果確定と取消: 既存Runの更新はRun行からロックし、C2取消と予約処理は同じトランザクションで確定します。応答受信後は60秒と実効送信リースの長い方を成果確定リースに使い、失効後に未精算の予約が残っていれば `uncertain` へ移します。DBトランザクションは `COMMIT` 試行前の `40P01` または `40001` に限り、初回を含め最大3回実行します。
- 検証: 新規Unit/IntegrationテストはVitest（`apps/server/vitest.c2.config.mjs`・`vitest.c2-integration.config.mjs`）。製品E2Eは隔離DB・ロールを自動作成・削除する `node --experimental-transform-types test/c2-external-transfer-e2e.mjs`（実Nitro HTTP・Playwrightブラウザ・ローカルstubを使用）です。

## 第1期再設計の基盤PoC

以下はPoCごとの実行記録です。製品環境の構築には開発・運用ガイドを使用してください。[開発・運用ガイド](docs/operations.md)

Vue・Vite・Nitro の最小構成を Node.js 24.19.0 と pnpm 12.29.0 で検証しています。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

起動ログのURLを開き、「API 接続確認」に進むと、同一オリジンの `/api/health` にアクセスします。確認中のリクエストはボタン操作か画面離脱で取り消します。

```sh
pnpm --filter @siso-den/server typecheck
pnpm --filter @siso-den/web typecheck
pnpm --filter @siso-den/web build
pnpm --filter @siso-den/web start
```

本番成果物は `apps/web/.output/` に生成されます。

### INT-T02 PostgreSQL・Drizzle

リポジトリ直下で実行します。検証用 PostgreSQL 17.12 は `127.0.0.1:55432` に公開され、データは専用 Docker ボリュームに保存されます。

```powershell
docker compose -f compose.poc.yaml up -d --wait postgres
pnpm --filter @siso-den/server exec drizzle-kit migrate --config=drizzle.poc.config.ts
docker compose -f compose.poc.yaml exec -T postgres psql -v ON_ERROR_STOP=1 -U siso_poc_migrator -d siso_poc -f /poc/permissions.sql
node --test apps/server/poc/db/constraints.test.ts
```

Nitro の DB 疎通確認は、以下の設定でアプリを起動してから `/api/health/db` にアクセスします。環境変数の設定値はローカル PoC 専用です。

```powershell
$env:SISO_POC_DATABASE_URL = 'postgresql://siso_poc_app:poc_app_local@127.0.0.1:55432/siso_poc'
pnpm dev
```

起動したポートに対して `curl.exe -i http://127.0.0.1:5173/api/health/db` を実行すると、接続できるときは `200`、DB に接続できないときは `503` が返ります。環境変数が未設定なら `404` です。

Kysely 0.29.10 との比較は `constraints.test.ts` と同じ検証用DBで実行します。

```powershell
node --test --test-timeout=60000 apps/server/poc/db/kysely.test.ts
```

PGroonga と pgvector の共存は別の DB で検証します。

```powershell
docker compose -f compose.poc.yaml --profile extensions up -d --build --wait postgres-extensions
docker compose -f compose.poc.yaml exec -T postgres-extensions psql -v ON_ERROR_STOP=1 -U siso_poc_admin -d siso_poc -f /poc/extensions.sql
docker compose -f compose.poc.yaml --profile extensions stop
```

### INT-T03 DB更新と Job 登録の原子性

INT-T02 の PostgreSQL 起動、アプリ側マイグレーション、DB権限の設定を済ませた状態で実行します。

```powershell
pnpm --filter @siso-den/server exec graphile-worker -c 'postgresql://siso_poc_migrator:poc_migrator_local@127.0.0.1:55432/siso_poc' --schema-only
docker compose -f compose.poc.yaml exec -T postgres psql -v ON_ERROR_STOP=1 -U siso_poc_migrator -d siso_poc -f /poc/register-revision-job.sql
node --test --test-timeout=20000 apps/server/poc/jobs/transaction.test.ts
```

Drizzle のトランザクションで校訂版を保存し、同じ接続から登録関数を経由して Graphile Worker の `add_job` を呼び出します。登録関数は固定の検証用 Task に、保存済みの版の参照IDだけを渡します。PoC ではキューのスキーマを作成するロールと Worker のロールに `siso_poc_migrator` を使います。

テストは別接続と実際の Worker から、コミット前の不可視性、コミット後の処理、ロールバック、登録失敗、保存失敗、同じ版を起点とする並行更新を確認します。

### INT-T04 Worker の再試行・復旧・二重確定防止

INT-T02 の検証用DBを起動し、新しいマイグレーションを適用してから実行します。テストは専用の `graphile_worker_t04` スキーマを使います。

```powershell
docker compose -f compose.poc.yaml up -d --wait postgres
pnpm --filter @siso-den/server exec drizzle-kit migrate --config=drizzle.poc.config.ts
node --test --test-timeout=25000 apps/server/poc/jobs/recovery.test.ts
```

テストでは通常停止、一時障害後の自動再試行、試行上限、強制終了後の復旧を実際の Worker で確認します。強制終了のケースでは子プロセスの終了を確認してから、その Worker ID を指定して公式の `forceUnlockWorkers` を呼び出します。復旧前後の実行権は検証用の Run に連番で記録し、成果の確定時に最新の実行権と未確定状態を PostgreSQL の同じ更新条件で確認します。

Graphile Worker 0.18.1 の既定設定では、通常停止とタスク完了が重なったときに、成果が保存されても Job のロックが残りました。通常停止のテストでは `completeJobBatchDelay: 0` を指定し、停止後に Job が取り除かれることを確認します。この値は PoC で検証した設定です。

実 SIGTERM の再現には Linux 専用の `apps/server/poc/jobs/sigterm-worker.ts` を使います。PostgreSQL が稼働する Linux 環境で `SISO_POC_SIGTERM_DB_URL` に `siso_poc_migrator` の接続URLを設定し、`apps/server` で `node --experimental-strip-types poc/jobs/sigterm-worker.ts` を実行します。Graphile Worker 0.18.1 は停止完了後に自己へ SIGTERM を再送して終了コード143で終わるため、成功の確認は実行中 Task の完了ログと `graphile_worker_t04_signal._private_jobs` の残存0のDB照合で行います。

自動でロックが期限切れになるまでの待機、実環境での Worker 死活判定、外部処理の取消と送信結果不明時の扱いは、この PoC の検証範囲外です。

### INT-T05 原典保存とバックアップ復元

リポジトリ直下で実行します。テストは合成データとOSの一時ディレクトリを使います。同じファイルシステム上で一時ファイルのサイズと SHA-256 を照合し、確定先には上書きできないハードリンクを作ってからDB参照を保存します。

```powershell
docker compose -f compose.poc.yaml up -d --wait postgres
pnpm --filter @siso-den/server exec drizzle-kit migrate --config=drizzle.poc.config.ts
docker compose -f compose.poc.yaml exec -T postgres psql -v ON_ERROR_STOP=1 -U siso_poc_migrator -d siso_poc -f /poc/permissions.sql
node --test --test-timeout=45000 apps/server/poc/storage/storage.test.ts
```

照合では一時ファイル、孤立ファイル、欠損、破損を区別します。復元試験では外部からの書き込みがない状態で `pg_dump` と原典ファイルを退避し、同じ PostgreSQL インスタンス内の空DBと、新しい保存先へ復元します。DB ロールは Compose で用意した検証用ロールを再利用します。`SISO_POC_RESTORE_SEPARATE=1` を設定した場合のみ、別の PostgreSQL インスタンスへの復元を試験します。稼働中の書き込みとの整合、オンラインバックアップの整合は後続検証です。

ロール定義（パスワード除く）と検索拡張込みの復元は、extensions プロファイルの別インスタンス 2台で検証します。

```powershell
docker compose -f compose.poc.yaml --profile extensions --profile extensions-restore up -d --build --wait
node --test --test-timeout=120000 apps/server/poc/storage/extension-restore.test.ts
docker compose -f compose.poc.yaml --profile extensions --profile extensions-restore stop
```

復元試験は `pg_dumpall --roles-only --no-role-passwords` で検証用ロールを、`pg_dump -Fc` と `pg_restore --single-transaction` で拡張・インデックス・ACL を別インスタンスへ復元し、PGroonga の全文検索と pgvector の距離計算が復元先で動作することを照合します。

### INT-T06 認証・招待・認可

INT-T02 の起動、マイグレーション、権限設定を済ませた検証用DBで実行します。

```powershell
node --test --test-timeout=25000 apps/server/poc/auth/auth.test.ts
node --test --test-timeout=60000 apps/server/poc/auth/service-credential.test.ts
docker build --tag siso-den-phase1-poc:local .
```

`service-credential.test.ts` は、検証用 DB ロールへの最小権限付与、旧パスワードでの接続拒否、`ALTER ROLE` による資格情報の更新を確認します。

Nitro の認証 PoC は `SISO_POC_DATABASE_URL`、`SISO_POC_AUTH_ORIGIN`、`SISO_POC_AUTH_SECRET` を設定したときに有効になります。空DBからの初期化では `SISO_POC_INITIAL_OWNER_USERNAME` と `SISO_POC_INITIAL_OWNER_PASSWORD` も指定します。

合格条件ごとの判定と残作業は [Phase 1 基盤 PoC 記録](docs/phase-1-poc.md) に記載します。

### INT-T08 AIパイプラインのフォールバック・来歴・予算再判定

INT-T02 の検証用DBを起動し、`0007_ai_pipeline` を含むマイグレーションを適用してから実行します。実APIは使わず、モック Provider で障害と送信条件を再現します。

```powershell
docker compose -f compose.poc.yaml up -d --wait postgres
pnpm --filter @siso-den/server exec drizzle-kit migrate --config=drizzle.poc.config.ts
node --test --test-timeout=30000 apps/server/poc/ai/pipeline.test.ts
```

パイプラインは承認済み候補の順に試行し、各送信の直前に予算の原子予約と送信条件の再評価を行います。一時障害時は次の承認済み候補へ切り替え、未承認候補は呼びません。予算・送信条件のどちらかが拒否されれば Run は保留になり、外部送信は発生しません。試行ごとに Provider・結果・使用量・費用を `ai_poc_attempt` に記録します。

### INT-T09 入力版固定・旧成果保持・結果不明の照合

T08 と同じ検証用DBで `0008_t09_artifact` を含むマイグレーションを適用してから実行します。

```powershell
docker compose -f compose.poc.yaml up -d --wait postgres
pnpm --filter @siso-den/server exec drizzle-kit migrate --config=drizzle.poc.config.ts
node --test --test-timeout=30000 apps/server/poc/ai/versioned.test.ts
```

Run は開始時に入力版を固定し、成果は入力版ごとの通番で `ai_poc_artifact` に追記します。再生成でも旧成果を更新・削除しません。Provider が結果不明を返した場合は予算を予約したまま保留し、照合（`reconcile`）で判明するまで代替候補にも再送信しません。照合で成功なら再送信せず記録だけで確定し、lost なら失敗扱いで次の承認済み候補へ進みます。DB確定に失敗した場合は送信済みの記録が残り、再開時に再送信も再精算も行いません。

## 旧Nuxt試作品の自動掲載

この節以降はSQLite・Nuxt試作品とファイルベースのPDF取り込みの記録です。日次生成には外部送信が含まれます。製品WorkerのOCR・現代語訳を使う場合は上記の製品手順を参照してください。

.env に OPENAI_API_KEY を設定して再起動する。OPENAI_MODEL で gpt-4.1-mini を変更可能。
pnpm daily で実データを手動生成できる。通常は同じJST日付の公開済み記事を維持する。
pnpm daily --force で当日分を再生成し、成功時に原文・訳・用語解説・出典を上書きする。既存コメントは新しい文章の下に残る。DEMO=1 でも手動生成は通常用DBを使用する。
対象PDFは lib/books.config.ts で管理する。pnpm test 後に開発サーバーを再起動。本番では再ビルドして反映する。PDFから作成したローカルJSONだけを読み込み、候補本文をOpenAIに送信する。
起動時と毎日0時（日本時間）に最大3回試行し、失敗時は前回分を維持する。
未取り込み・破損した史料は抽選から除外する。全件利用できない場合は外部通信せず終了する。初回失敗時は準備中表示。OCRの誤り、試訳、各史料の利用条件を公開前に確認する。

## 旧Nuxt試作品の運用

pnpm build 後に pnpm start。本番環境変数はホスト側で設定する。
Railwayでは単一常駐プロセスでスリープを無効にし、永続ボリュームを /data にマウントして DATA_DIR=/data を設定。
DEMO=1 はデモ専用。実運用では解除し、OPENAI_API_KEY を指定する。
コメント投稿は500文字まで。接続元IPごとに10秒間隔。リバースプロキシ配下では同じIP扱いになる場合がある。

## 旧Nuxt試作品のテスト

pnpm test でSQLiteと生成処理を検証。pnpm test:dev で開発サーバーを起動してモジュールの読み込みと画面・APIを検証。pnpm build 後に pnpm test:prod で一時DBを使い画面と投稿APIを検証。

[デモ原典](https://dl.ndl.go.jp/pid/1092365/10)




## PDF取り込み

Windowsで初回セットアップする場合（導入済みなら不要）

```powershell
py -m pip install --target .data/uv uv
.data/uv/bin/uv.exe venv .data/ocr-env --python 3.12
.data/uv/bin/uv.exe pip install --python .data/ocr-env/Scripts/python.exe ndlocr-lite==2.0.0 pypdfium2==4.30.0
```

### NVIDIA GPUでOCRする（Windows・任意）

上のセットアップ後、プロジェクト直下のPowerShellで `nvidia-smi` を実行し、GPU名が表示されることを確認する。GPUを使う場合だけ、次のコマンドでCUDA用ライブラリを `.data/ocr-gpu` に追加する。CPU用の環境はそのまま残す。ダウンロードは約1.7GBで、展開用に数GBの空き容量が必要。

```powershell
.data/uv/bin/uv.exe pip install --python .data/ocr-env/Scripts/python.exe --target .data/ocr-gpu --no-deps onnxruntime-gpu==1.22.0 nvidia-cuda-runtime-cu12 nvidia-cuda-nvrtc-cu12 nvidia-cublas-cu12 nvidia-cufft-cu12 nvidia-cudnn-cu12==9.29.0.40
```

実際の史料を取り込む前に、一時PDFで動作確認できる。

```powershell
.data/ocr-env/Scripts/python.exe lib/test_ocr.py
```

`OCR cuda` はGPUでの処理開始、`CUDA 初期化成功` は各モデルの初期化を示す。途中で `GPU処理失敗` が出ずに `PDF OCR OK` まで進めばGPUでの検証は完了。GPUの初期化や推論に失敗すると、そのバッチから同じPDFの最後までCPUで処理する。CPUでも失敗した場合は処理を中止し、既存のJSONを維持する。

### PDFをファイル名で登録する

1. プロジェクトの `sources/` にPDFを置く。日本語、全角括弧、空白を含む名前も使用可能。
2. `lib/books.config.ts` にファイル名を拡張子まで正確に書く。下の例は2冊を登録した場合。手元にあるものだけを記載する。

```ts
export default [
  { file: '御日誌.pdf', title: '神理教々祖御日誌', author: '佐野経彦 著' },
  { file: '古文書 （上）.pdf', range: [15, 50] },
] as const
```

必須項目は `file` のみ。書名と著者を省略すると、初回取り込み時に拡張子を除くファイル名と「著者不詳」が入る。日次生成では設定した書名・著者が優先される。`range` はOCRと日次生成に使う開始・終了ページ（両端を含む）。省略すると取り込み済みの全ページが対象。設定変更後は開発サーバーを再起動し、本番では再ビルドする。

### ローカルOCR

```powershell
pnpm ocr --dry-run
pnpm ocr
```

登録した未取り込みのPDFをまとめて処理する。pnpm ocr --dry-run で各PDFの処理範囲だけを確認できる。--from と --to は指定した側だけ設定の range より優先する。特定の1冊だけを処理する場合は次のように指定する。

```powershell
pnpm ocr "古文書 （上）.pdf" --from 15 --to 50
```

通常はPDFの1ページ目を1と数える。原典の途中から始まるPDFでは `--first 9` のように先頭のコマ番号を指定できる。この場合は第9コマがPDFの1ページ目で、範囲も原典のコマ番号で指定する。

### 中断からの再開と再認識

既定の `--device auto` はGPU環境があればCUDAを試し、なければCPUを使う。CPUだけで処理するには `--device cpu` を付ける。

最大12ページずつ、完了した分を `.data/ocr/pages.sqlite` に保存する。中断時は同じコマンドを再実行する。PDFの内容とNDLOCR-Liteのバージョンが同じなら、範囲を変えても処理済みページを再利用する。CPUとGPUでキャッシュは共通。`DATA_DIR` を設定した場合は、SQLiteとJSONの両方をその配下の `ocr/` に保存する。

```powershell
# キャッシュを使ってJSONを作り直す
pnpm ocr "御日誌.pdf" --replace

# キャッシュを使わず、GPU優先で再認識する
pnpm ocr "御日誌.pdf" --replace --refresh

# CPUで再認識する
pnpm ocr "御日誌.pdf" --replace --refresh --device cpu
```

保存先は既定で `.data/ocr/御日誌.pdf.json`。同名ファイルの再取り込みには `pnpm ocr "御日誌.pdf" --replace` を使う。指定した範囲だけで既存のJSON全体を置き換えるので注意。日次生成の範囲だけを変える場合は設定の `range` を変更すればよい。

NDLの原典リンクを付ける場合に限り、設定の該当行に `pid: '1025380'` などを追加する。ファイル名のJSONがない場合は同じPIDの旧JSONを読み込める。PIDなしの場合は書名・著者・ページ番号を表示する。

OCRのみならOpenAIへの送信はない。通常モードの起動時、毎日0時、手動生成時には本文がOpenAIへ送信されるため、利用条件を事前に確認する。

検証用PDFのテストは .data/ocr-env/Scripts/python.exe lib/test_ocr.py を実行。
