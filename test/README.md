# 製品E2E・検証スクリプト

製品機能の縦断的な検証スクリプト群。単体・合成プロセスのテスト（`apps/server/src/ocr/subprocess.test.ts`）とは分けて置き、実際のNitro API・PostgreSQL・Graphile Worker・必要に応じて実NDLOCR-Liteとブラウザに接続して実行する。

いずれもローカルの開発用DB・ローカルストレージ・検証用の合成史料（または明示的に許可された実史料PDFのローカルOCR）を対象とし、外部AIへの送信・課金は行わない。テストデータとして作ったRun・校訂版・版の履歴は来歴として残る設計のため、検証後のDB削除は行わない。

## 前提

- ローカルPostgreSQL（`compose.siso.yaml`、`127.0.0.1:55433`）が起動し、マイグレーション・`permissions.sql`・Graphileスキーマ・`register-ocr-job.sql` が適用されていること。
- リポジトリ直下の `.env` に `SISO_DATABASE_URL`・`SISO_AUTH_ORIGIN`・`SISO_AUTH_SECRET`・`SISO_STORAGE_ROOT`・`SISO_INITIAL_OWNER_USERNAME`・`SISO_INITIAL_OWNER_PASSWORD` があること（資格情報はスクリプトが環境変数から読み、表示しない）。
- `.data/ocr-env` のOCR用Pythonと `.data/xsd/` の固定XSD（`pnpm xsd:fetch`）があること。実OCRを伴うものは `lib/ocr_pipeline.py` の許可済みPDF `sources/佐野 - 1930 - 神理教々祖御日誌 2.pdf`（またはAPI経由でアップロードした画像原典）を使う。

## 機能5のテスト

- `node --env-file=.env test/editorial-e2e.mjs`（API・DB・競合・権限・原典プレビュー。Nitro開発サーバーが必要、OCR Worker不要）
- `node --env-file=.env test/editorial-ui-e2e.mjs`（Playwright + Edge の実ブラウザ検証。Nitro開発サーバー `127.0.0.1:5173` が必要。スクリーンショットは `.data/feature5-desktop.png`・`.data/feature5-mobile.png` に保存する。ローカルで既にOCR成果がある史料を使って校訂版の作成と採用を行う）

## 各スクリプト（機能4）

リポジトリ直下で実行する（`--env-file=.env` を付ける）。

- `node --env-file=.env test/editorial-e2e.mjs`
  - 機能5のAPI・DB検証。OCR成果の閲覧、校訂保存（CRLF・異体字の無変換）、`siso_app` による `artifacts.body` UPDATE拒否、同時編集のOCC（4並行で1件のみ成功）、memberによる編集・採用拒否、正式採用と旧版保持、二重採用の防止（逐次・並行）、失敗時のロールバック整合性、原典PNGプレビュー。Nitro開発サーバー（`127.0.0.1:5173`）が起動していればOCR Workerは不要（追加のOCR実行をしないため）。
- `node --env-file=.env test/ocr-product-e2e.mjs`
  - 機能4の製品OCR RunのE2E（許可済みPDF16ページ目の成功・成果2件・実行中の取消・取消の冪等性）。別ターミナルで `pnpm worker:ocr` を起動しておくこと。テストごとに検証用の合成史料を新規作成し、原典として許可済みPDFをアップロードする。
- `node --env-file=.env test/ocr-worker-cases.mjs`
  - 画像原典Runの成功と、Taskの `abortSignal` 中断（Worker停止相当）から再試行で成果が重複せず1組だけ確定することの検証。Workerの子プロセスを別に立てず、スクリプト内から `createOcrTask` を直接実行する（TaskのDB接続には `SISO_DATABASE_URL` の `siso_app` を使う）。
- `node --env-file=.env test/ocr-permission-loss.mjs partA` / `partB`
  - OCR実行の開始時／実行中の権限喪失でRunが `failed`（`permission_denied` / `permission_revoked`）となり成果が残らないことの検証。
  - `partA` はWorkerが動いていない状態で実行し、スクリプト自身がWorkerプロセスを起動・終了させる。`partB` は先に `pnpm worker:ocr` を起動しておいて実行する。いずれも実行後にownerロールを復旧する。

各スクリプトはデータベースに検証用レコードを追記する（不変の来歴を壊さないため既存レコードの削除はしない）。再実行しても成功するように書いている。
