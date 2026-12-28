# OCR実行ライフサイクル・状態復元の実装記録（2026-12-29）

対象ブランチ: `feat/ocr-ui`（基点 HEAD `33e7bfba8e00f120e48cbd7be40ce16f4b5417fe`）。変更は未コミット・未push。
設計の正本は Outline Wiki の承認済み垂直スライス詳細設計（§1.3・§3.4・§4・§5、URL: https://outline-wiki.pitamai.com/doc/1-4ru8R4e221 ）。本文の状態遷移や権限区分・取消仕様は変更していない。

## 1. 実装した内容

- **サーバー側のRun状態復元**: `GET /api/sources/:id/runs?originalFileId=&version=` を追加。Runを正本とし、Artifactの存在だけから実行状態を推測しない。返す内容は `RunDto`（`progressCurrent`・`progressTotal` を含む）に加え、`attempts` 要約、`failureCode`（`runs.result` のうち `/^[a-z0-9_]{1,64}$/` の機械判読コードのみ。それ以外や内部文字列は出さない）、`rawArtifactId`・`altoArtifactId`・`hasArtifacts`。
  - 認可は `authorizeSourceReader` に加え、対象 `sources` 行が `reader.canRead` を満たすことを確認し、満たさなければ 404。`kind='ocr'` のみ最大100件を `createdAt` 降順で返す。
- **二重実行のサーバー側防止**: `POST /api/sources/:id/runs` のトランザクション内で、キー `ocr-run:<sourceId>:<originalFileId>:<inputVersion>:<pageFrom|'all'>:<pageTo|'all'>` の `pg_advisory_xact_lock(hashtextextended(key, 0))` を取得する。
  - ロック下で同一 `sourceId`・`originalFileId`・`inputVersion`・`pageFrom`・`pageTo`（NULLは `IS NULL` 一致）かつ `status in ('pending','running')` の既存Runを検索する。
  - 見つかれば新規INSERTもJob登録も行わず、既存RunをHTTP **200** で返す。見つからない場合のみ従来どおりRun作成＋`siso.register_ocr_job` を同一トランザクションで行いHTTP **201** で返す。
  - `succeeded`・`failed`・`unknown`・`cancelled` はアクティブ条件に含めないため、終端後の正当な再実行は別Runとして受け付ける（永久禁止しない）。
  - 取消との競合は既存の条件付き更新（`pending`/`running` のみ `cancelled`）と `finalizeSuccess` の `FOR UPDATE`＋`status='running'` 確認で防ぐ既存設計を維持している。
- **実ページ進捗（後からの追記依頼対応）**: 架空の進捗率は使わず、実処理の完了ページ数を返す。
  - `siso.runs` に `progress_current`・`progress_total`（ともに `integer`・NULL可）を追加するマイグレーション `0004_lucky_randall_flagg.sql` を追加。
  - Run作成時に対象ページ数を確定して `progress_total`（PDF全ページならPDF総ページ数、ページ範囲指定ならそのページ数、画像は1）と `progress_current = 0` を記録。
  - `executeOcr` に任意引数 `onProgress(processedPages, totalPages)` を追加し、開始時（0）と各バッチの生出力・ALTO検証完了時に実ページ数を通知する。`ocr-task.ts` のコールバックが `status='running'` のRunに対してのみ進捗をUPDATEする（`cancelled` 後は更新しない。進捗書き込みの一時失敗で本実行は落とさない）。
  - `runDto` に `progressCurrent`・`progressTotal` を追加（既存の `toRunDto` を使う全APIで返る）。
- **`/sources` の表示とポーリング**（`ocrQueued` のローカル真偽値は廃止）:
  - 初期表示・原典切替・再読み込み時に `GET /api/sources/:id/runs` から復元する。表示するRunは選択中の原典・版の `pending`/`running` を優先し、なければ最新の1件（`utils/ocr-run-state.ts` の `selectOriginalRun`）。
  - `pending`・`running` の間だけ既存の `GET /api/runs/:id` を1.5秒間隔でポーリングし、進捗と `attempts` を反映する。終端へ遷移したら一覧APIを1回取り直して成果物ID・`failureCode`・`finalizedAt` を更新し、ポーリングを止める。原典切替・画面離脱・ブラウザ再読み込みではAbortControllerで取得とタイマーを止める。
  - 状態別表示:
    - 未実行: 対象（原典名・版・全ページ）と「OCRを実行」ボタン。
    - 実行待ち・実行中: 状態ラベル・Run ID・対象範囲・試行回数を表示し「OCRを実行」は無効化。「進捗: N / M ページ」と `<progress>` を実績値で表示（`progressTotal` 不明の過去Runではバーを出さない）。「実行を取消」ボタンも提供。
    - 成功: 成果確定と成果物の保存を表示し、そのRunのALTOを直接開く `/ocr-review?id=<id>&artifact=<altoId>`（「このRunのOCR結果を確認する」）と再実行ボタンを表示。従来の「OCR結果の確認・校訂」リンク（`/ocr-review?id=<id>`）も維持し、未指定時の `/ocr-review` 初期選択は従来の最新系列選択（`pickLatestAltoId`）のままとする。
    - 失敗: 安全な対応表（`ocrFailureMessage`）から理由を表示し「OCRを再実行」を出す。過去Run・Artifactは保持する。
    - 結果不明: 「状態照合が必要」「自動での再送は行わない」を明示し「OCRを再実行」と「状態を再取得」を表示する。自動再送はしない。再実行は2段階で、1回目の押下では確認案内を出すだけでRunを作らず、既存Run・保存済み成果物を確認したうえで「確認して新しいRunを実行」を押した場合だけ別の新規Runを作成する（過去Run・成果物は保持）。
    - 取消済み: 取消済みであることと成果が確定しない旨を表示し「OCRを再実行」で新しいRunを作れる。
  - 通信失敗・POSTタイムアウト・5xx時: 成功・失敗に誤認せず自動再送もしない。POSTの応答を受け取れなかった場合は `GET /api/sources/:id/runs` でサーバー側のRunと照合し、既に受け付けられたRunがあればその状態を表示する。

## 2. ローカル環境で確認された既存の制約（コード外の運用条件）

- **`init.sql` で初期化した開発DB**: `siso` スキーマのテーブルは存在するが `drizzle.__drizzle_migrations` が0件のため、`drizzle-kit migrate` は `0000` から再適用しようとして失敗する（終了コード1）。そのため手元の開発DB（`siso-den-product-db-postgres-1` の `siso`）には `0004` の `ALTER TABLE ... ADD COLUMN` 2文のみを直接適用した（既存データへの変更なし）。隔離テスト用の空DBでは `drizzle-orm` の `migrate()` で `0000`〜`0004` を正常に通しで適用できている。
- **`pnpm worker:ocr` の起動**: 依存の `evaluation/input.ts` がTypeScriptのパラメータプロパティを使うため、Node 24の既定strip-onlyモードでは `SyntaxError [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]` で起動に失敗する。ルート `package.json` の `worker:ocr` に `--experimental-transform-types` を追加して修正した。
  - また `.env` に `SISO_DATABASE_URL`（`siso_app`）のみがある場合、Graphile本体の接続にそのまま使うと `permission denied for schema graphile_worker` で落ちる。手元ではGraphile接続に `siso_migrator`、業務SQL（`SISO_WORKER_TASK_DATABASE_URL`）に `siso_app` を使い、SQL関数・Graphileスキーマは事前適用済みとして `SISO_WORKER_APPLY_MIGRATIONS=false` で起動した（`docs/operations.md` に手順を追記）。区切り時点でもこのWorkerはバックグラウンドで起動している。

## 3. 検証結果（実際に実行したものだけ）

### 合格したもの

- `pnpm --filter @siso-den/server typecheck`、`pnpm --filter @siso-den/web typecheck`、`pnpm --filter @siso-den/web build`（いずれも終了コード0。ビルドの `ocr-review` チャンク500 kB超警告は既存のもの）。※進捗用 `package.json` とREADME/operations.md の追記以外の最終コードで実施。
- `node --test test/ocr-run-state.test.mjs test/phase-a-safety.test.mjs test/phase-b-workflow.test.mjs test/typesetting-model.test.mjs`: 19件合格・0失敗。
- `pnpm context:validate`・`pnpm context:test`: 妥当・12件合格。
- 既存回帰 `source-registration.test.mjs`（隔離DB・最終コードで再実施）: 1件合格（史料登録〜原典PDF保存〜プレビュー〜手動OCRの受付と `/ocr-review` 導線の既存期待値を維持）。
- 既存回帰 `apps/server/src/evaluation/product.test.ts`（`node --experimental-transform-types --test`・隔離DB。`runDto` の進捗列・`0004` 追加後に実行）: 13件合格・2件スキップ・0失敗（従来のベースラインと同じ内訳）。

### 部分的に確認できているもの（新規ライフサイクルE2E `apps/server/src/runs/ocr-lifecycle.test.mjs`）

新規E2Eは1回の完走をもって全項目合格とはなっていない。途中経過で個別に通過した範囲は以下のとおり。

- 第1回の実行（約9分間の実行後、最終ステップでのみ失敗）では、以下の実DB・実Nitro・実OCR Task・実Edgeブラウザの確認まで到達・通過している:
  - 8並行POSTで201が1件・他は200で同一Run IDに収束し、DBのRun数1件・Graphileジョブ数1件。
  - タイムアウト切断後の再POSTが既存Run IDを返すこと。`member` ロールに対してRun一覧が404になること。
  - 実NDLOCR-Lite（CPU、`batchSize=1` の4ページ合成PDF）で `progressCurrent` の実績値が 0・1・4 を含み段階的に増えること、Runが `succeeded`・`progressCurrent=4/4` で終わり、`ocr_raw`/`ocr_alto` が1組のみ作られること。実行中の追加POSTが同じRunを返すこと。
  - 別Run実行中に `/ocr-review` へ離脱→戻る・ブラウザ再読み込みを行っても同じ実行中Run ID・`<progress>`・無効化された実行ボタンが復元されること。
  - 明示的な再実行で過去Run（r1）の成果物が消えず、新Run（r2）完了後に2つのALTO系列が `/ocr-review` で切り替えて閲覧できること（Run別ALTO直リンク含む）。
  - Worker停止相当の `abortSignal` 中断（12秒後）でRunが `running` のまま・成果0件・attemptに `worker_shutdown` が残り、再実行で `succeeded`・成果2件のみ、終端後のTask再配信でも成果が増えないこと。
  - 利用者取消後にTaskを実行してもRunが `cancelled` のままで成果0件であることと、画面に「取消済み」が出ること。
  - 実原典ファイルの一時改変による `original_hash_mismatch` の失敗で、Runが `failed`・安全な理由コードと日本語説明・再実行ボタンが出て、内部パス等が表示されないこと。
  - 別原典（`unknown`／`cancelled`／`succeeded` の混在）を切り替えても表示状態が混ざらないこと。
- 第1回失敗箇所だった「POSTのサーバー受付後にブラウザへ応答を返さない」ケースは、単体の診断スクリプトでは正常に `実行待ち` へ復元し自動再送も1回のみであることを確認した。第1回の失敗はテスト実行と並行して行ったWeb本番ビルドによるVite開発サーバーへの干渉が疑われる。
- その後の第2回・第3回の実行はいずれも最終ステップに達する前に中断している（第2回はテスト側のポーリング照合がRunの終端直後の再実行まで同一Runと比較して誤検知したため。サーバーの二重防止自体の不具合ではない）。

### 未検証・未完了

- 最終版の `ocr-lifecycle.test.mjs` を最後まで完走させて全項目合格させること（実行のたびに並行ビルドや途中のソース変更をせず行う必要がある）。
- 結果不明の2段階確認UI（「OCRを再実行」→「確認して新しいRunを実行」）を実ブラウザで実行する最新の自動E2E（型検査は通過しているが、ブラウザ検証は未完了）。
- プログレスバーの画面上の値が中間値（例: `1/4`）へ変化する表示までのブラウザ断言（DB・APIの実進捗は実測済み、画面上は `<progress>` の表示とmax属性の存在を確認）。
- 実際の独立したGraphile Workerプロセスによる自動ジョブ取得でのライフサイクル全体（本テストでは `createOcrTask` をテストプロセスから直接起動して制御しており、利用者用の手元Workerプロセスでは稼働確認のみ）。
- 本番ビルド（`node-server`）での今回UIの動作、Caddy等のリバースプロキシ越しのポーリング。

## 4. 次に行うこと（再開手順）

1. 並行して `web build` やソース編集を行わない状態で、空の `siso_ocr_lifecycle_test` へ対し次を実行する:
   `SISO_OCR_LIFECYCLE_TEST_DB_URL='postgresql://<管理者>' node --test --test-reporter=spec apps/server/src/runs/ocr-lifecycle.test.mjs`
2. ライフサイクルE2Eの完走確認後、Outline Wiki の実装記録を追記更新する。
3. 既存DBへ適用する場合は `0004` の適用方法（`init.sql` 由来DBとマイグレーション管理DBの違い）に注意する。`siso_app` の `runs` はテーブル単位のUPDATE権限があるため追加列にも権限が及ぶ（`permissions.sql` の変更は不要）。
