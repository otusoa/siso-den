# OCR-QA-07 原典・ALTOと製品実行経路の接続検証

判定は部分達成。登録済み原典とOCR成果からの切り抜き照合、および製品と同じDB権限での評価Run実行を個別に検証した。原典から生成した入力を評価Workerへ渡す製品経路と、評価結果を返す製品HTTP APIは未接続。

## 原典と座標

- QA-05-3の許可済み16ページについて、既存OCR Runが参照する原典を登録先ストレージから読み、`ocr_raw` と `ocr_alto` のXMLハッシュ、再変換したALTO、ページ番号と寸法を照合した。既存の入力Manifestと切り抜き3領域を再検証し、外側目印方式では写真部分の変更画素が3領域とも0だった。製品DBの読取りと既存証拠の照合のみを行った。
- `line_4` は隣接列が切り抜きに39,270 px²、評価矩形に15,708 px²重なった。`line_8` はそれぞれ11,340 px²、3,948 px²だった。切り抜きの余白による混入と、元ALTO矩形自体の重なりを区別する。外側目印と青枠は比較条件として維持し、派生矩形は `altoBox` と区別する。
- 合成PDFの0°・90°、300 DPI、縦横のALTO、旧字体とIVSで、切り抜き内の写真部分を元の描画済みページへ戻し画素を比較した。ページ範囲・寸法・倍率・XMLハッシュ・矩形が一致しない場合は入力生成を拒否する。任意回転した表示座標やPDFのベクトル座標への逆変換は今回の検証範囲外。QA-06の所見検証では、復元できない位置を確定矩形にせず申告座標として保持した。

## 制限ロールとモック評価

- 検証専用PostgreSQLに製品マイグレーションと `permissions.sql` を適用した。Run登録、原典検証、取消、確認追記、Taskの業務SQLは `current_user = siso_app` で実行した。Graphileの初期化・キュー実行とテストデータ設定には別の管理接続を使った。業務接続にはキュースキーマのUSAGEと既存Artifact本文のUPDATEがないことを確認した。製品OCRの登録関数を参考に、検証専用DBに限って評価用の `SECURITY DEFINER` 関数を作り、固定Task・保留中の評価Run・Run IDのみのpayloadで、Run登録とJob登録を同じトランザクションに置いた。
- 合成原典を製品ストレージの `stageOriginal` / `publishOriginal` 経由で置き、実行要求を認可した後に `openVerifiedOriginal` で実ファイルのサイズ・SHA-256を照合した。原典が欠落する場合や他史料・別版・別Runの成果が混じる場合は登録を拒否した。Workerに渡した領域画像とOCR文字列にはQA-06の固定フィクスチャを使用した。
- 送信前記録のコミット後に、モックを呼ぶ直前に主体と許諾版を再確認する試験を追加した。許諾失効時は呼出し0件、予約0、精算0、成果0。既存の予算競合、送信前記録失敗、到達不明の照合、取消・権限剥奪、成果確定の再試行でも、重複送信・重複精算・重複成果を防いだ。実Providerと課金は使用していない。
- 部分疑義と判読保留の併存、確認追記、再評価後の旧成果保持をDBで検証した。評価は `ocr_evaluation`、人間の確認は `ocr_evaluation_review` の別レコードとして検証した。合成原典と元のOCR成果に変更がないことを比較した。

## 完了条件と製品統合に残る判断

| 条件 | 今回の判定 |
| --- | --- |
| 1〜3 原典・ALTO入力、逆変換、版とハッシュ | 部分達成。登録済み実原典の3領域と回転付き合成PDFで個別に確認。サーバーで生成した画像・文字列・座標を評価Runに束ねる一貫経路は未達。ルビ・割注の帰属、計測不能箇所の製品上の扱いも残る。 |
| 4 制限ロールでJob登録から成果確定 | 隔離DBで達成。製品Worker起動入口への接続、専用ログインでの運用権限、登録関数の配布と所有者は未検証。 |
| 5 APIの結果取得と認可 | 未達。製品Artifact DTOは評価・確認の種別を受け付けず、Run詳細は現状Attemptの `result` を返すため、入力画像を含むPoCの内部記録を公開する用途には使えない。HTTPからの取得、別史料・別版の拒否、権限剥奪後の拒否、校訂・採用APIの拒否は未検証。既存の校訂サービスは入力種別を `ocr_alto` に限定している。 |
| 6〜7 取消・権限剥奪・再試行と送信制御 | 隔離DBとモックで達成。製品の許諾・通信境界、送信直前確認と実通信の間の運用保証、プロセス強制終了からの復旧は未検証。 |
| 8 原典・OCR成果・校訂履歴の保全 | 合成原典とOCR成果の非変更を確認。実原典は読み取り専用で照合。製品APIを含む既存校訂履歴の比較は未実施。 |
| 9 回帰 | 下記の対象テストとサーバー型チェックが通過。製品HTTP E2Eは未実施。 |

製品昇格には、評価と確認の種別・物理表現を承認し、公開DTOの項目と認可範囲を確定する必要がある。選択肢は、QA-06の確認Artifactを利用して既存の詳細APIに評価用のDTOを加える方法と、確認の物理表現を確定するまで別の読取り専用評価APIで既存結果の公開範囲だけを検証する方法。どちらもAttempt内の送信前記録は内部に閉じ、対象史料・版・再認可をHTTPで検証する。画像生成の接続では、製品ストレージから取得した原典と検証済みのOCRペアからサーバーが領域を構成して固定し、モックには必要な画像と文字列だけを渡す。

## 再現手順

1. 空のローカル専用DB `siso_qa06_poc` を準備し、ロール作成と初期化ができる接続URLを `SISO_QA06_DB_URL` に設定する。資格情報はGitへ記録しない。テストは `siso_app` と検証用の登録関数を準備するため、製品DBで実行しない。URLがない場合はDB結合部分がスキップされる。
2. `pnpm --filter @siso-den/server exec node --test poc/ocr-qa/evaluation.test.ts poc/ai/pipeline.test.ts poc/ai/versioned.test.ts` を実行。15件通過。
3. ローカルのOCR Python環境と `.data/xsd` の固定XSDを用い、`.data/ocr-env/Scripts/python.exe -m unittest discover -s lib -p 'test_ocr*.py'` を実行。8件通過（既存の合成PDF OCRスモークも成功）。
4. 許可済みの登録データがある場合は、[QA-05-3](ocr-qa-05-3.md#再現手順)のA2・16ページのコマンドに、登録先ストレージにある原典をPDF引数として指定し、既存の `.data/ocr-qa-05-3-a2-16` に対して `--verify` を実行する。元画像・OCR本文・入力Manifestはローカルに置く。
5. `pnpm --filter @siso-den/server typecheck`、`pnpm test`（13件）、`pnpm context:validate`、`pnpm context:test`（12件）を実行。

参照は [QA-01](ocr-qa-01.md)、[QA-01 PoC](ocr-qa-01-poc.md)、[QA-02](ocr-qa-02.md)、[QA-03](ocr-qa-03.md)、[QA-04](ocr-qa-04.md)、[QA-05](ocr-qa-05.md)、[QA-05-2](ocr-qa-05-2.md)、[QA-05-3](ocr-qa-05-3.md)、[QA-06](ocr-qa-06.md)、[Phase 1 基盤PoC](phase-1-poc.md)、[Context索引](ai-context/INDEX.yml)、[検証タスク](ai-context/tasks.yml)、[決定](ai-context/decisions.yml)。製品設計と認可は [承認済み垂直スライス詳細設計](https://outline-wiki.pitamai.com/doc/1-4ru8R4e221) とContext ManifestのOCR・DB・DB-H・AUTH・AI-G・AI-H・AI-I・INTを参照した。

---

## 2026-12-28 追記：製品コードへの統合

上記の部分達成記録は過去の検証記録として保持する。今回、承認済みの既存製品基盤へ評価経路を実装し、原典・ALTOからの入力生成→制限ロールでのRun/Job登録→Graphile Worker→評価Artifact保存→認可付きHTTP API取得までの一貫経路を実測した。DBマイグレーション・新規テーブル・新規索引テーブルは追加していない（`decisions.yml` の設計決定・状態の変更もなし）。なお作業は未コミットの作業ツリーとして実施し、コミット・pushは行っていない。

### 実装内容

- **サーバー側の評価入力生成**: `lib/ocr_evaluate_input.py` と `apps/server/src/evaluation/input.ts`。
  - クライアントは `{ inputVersion, originalFileId?, ocrRunId, budgetId, display?, paddingX?, paddingY?, targets }` のみを送り、画像やOCR文字列・`imageBase64` の直接指定はZodのstrictスキーマで拒否（400）する。
  - 同一史料・同一入力版・`succeeded` の `ocr` Runと、そのRunに属する `ocr_raw`・`ocr_alto` 各1件、原典のID・SHA-256・サイズをDBとストレージで照合する。`ocr_raw` のXMLからALTOを再変換して既存ALTOと一致する場合だけ、およびXML・原典ファイル・切り抜きPNGのSHA-256が一致する場合だけ採用する。
  - 製品OCRと同じ描画倍率 `min(300/72, 4000/max(size))`・DPI・ページ寸法・回転をpypdfium2の再レンダリングで検証する。画像原典は倍率1・寸法一致を検証する。
  - ALTOの行から `altoBox`（元ALTO矩形）・`rect`（派生評価矩形）・OCR文字列を抽出し、行を持たない脱落疑義用の明示 `rect` もページ範囲内で受け付ける。範囲外・存在しない `lineId`・倍率不一致は入力生成を拒否する（誤った座標を作らない）。
  - 表示は外側目印方式（`markers`、白い外周10pxの外側に目印）を既定とし、`outline` も選べる。切り抜き画素本体（外周の内側）は元ページの対応画素と一致することをテストで確認した。`cropOrigin`・`cropSize`・`gutter`・`pageFromImageOffset`・`cropTargetRect` をManifestに記録し、切り抜き座標と元ページ座標を双方向に対応付ける。
  - 内部の固定Manifest（画像Base64含む）は実行中のみ `runs.result` に保持し、APIでは決してそのまま返さない（`toPublicManifest` で `imageBase64` を除き、公開側では `imageSha256`・`textSha256`・`payloadHash` で照合可能）。Run完了時は既存OCRと同じく `runs.result = null` となる。

- **Run・Job・Worker**: `ocr:evaluate` Task（`apps/server/src/worker/evaluation-task.ts`、`worker/index.ts` に登録）と、`register-ocr-job.sql` に追加した `siso.register_ocr_evaluation_job`（`SECURITY DEFINER`、固定Task `ocr:evaluate`・固定 `job_key`・`max_attempts = 3`・payload `{ runId }` のみ、実行は `siso_app` にのみGRANT）。
  - Run登録とJob登録は同一トランザクションで実行し、Tx内で主体の行ロック再認可と入力ハッシュ再照合を行う。重い切り抜き生成（Python子プロセス）はTx外で済ませる。
  - WorkerはTask内の業務SQLを `siso_app` で実行する構成を検証（`graphile_worker` スキーマUSAGEなし、`artifacts.body` UPDATE不可）。Jobのキュー読取接続はGraphile本体の接続を使用する（既存OCR Workerと同じ分離）。
  - AI-H/AI-I: QA-06と同じく予算の原子予約＋送信前許諾判定→送信前記録（Attempt `send_pending`）コミット→モック呼出し直前の主体・許諾版再確認→モック送信。Attemptの `result` には許諾版のみを残し、画像・Manifest・送信ペイロードは保存しない。結果不明（`unknown`）時は例外を投げてGraphileの再試行に委譲し、再開時は `send_pending` のAttempt IDで `reconcile` を優先するため再送しない。精算・成果保存・Run確定は同一Txで行い、取消または権限剥奪が競合した場合は成果を確定しない（判明済みの費用のみ精算する）。`GET /api/runs/:id`（既存汎用API）では `ocr_evaluate` の `attempts[].result` を `null` にして内部記録を返さない。
  - `worker/index.ts` に登録した既定モックは外部通信を持たず、環境変数 `SISO_EVALUATION_MOCK_ENABLED=true` の場合のみ `maySend` を許可する（未指定では `transfer_denied` で拒否）。実Provider用の通信コードは追加していない。

- **確認記録と公開HTTP API**（Zod・公開DTOは `packages/shared/src/index.ts` 末尾に追加。既存の `artifactKindSchema` や校訂・採用APIの契約は変更していない）:
  - `POST /api/sources/:id/evaluation-runs`: 評価Run手動作成。401（未認証・停止）、404（閲覧不可・別版・別史料/別版のOCR Run）、403（閲覧可だがmember等で実行権なし）、400（不正形式・範囲外領域・存在しない行・原典不整合）、409（固定後の入力変更）、201（Run DTO）。
  - `GET /api/evaluations/runs/:id`: Run詳細。公開用Manifest（画像Base64なし）、Attemptの要約のみ（`result` 列はSQLで選択しない）、評価Artifact ID一覧、終了コードのみの `failureCode`。クエリ `sourceId`・`version`・`ocrRunId` を付けた別対象参照は404。
  - `GET /api/evaluations/artifacts/:id`: 評価Artifact詳細・来歴（`sourceId`・`inputVersion`・`originalFileId`・`originalSha256`・`ocrRunId`・`rawArtifactId`・`altoArtifactId`・`budgetId`）・領域ごとの状態と所見・指摘一覧 `findings`・判読保留 `unreadableFindings`・部分疑義 `partialIssues`（同一領域に疑義と判読保留が併存）・人間の確認履歴 `reviews` を返す。`?sourceId=&version=&ocrRunId=` の不一致は404。`rect`（検証済み位置）を持たない所見は `reportedRect`（AI申告位置）のみで保持し、位置未確定のまま返す。`reviews` には `edited_by` ではなく `isOwn` のみを返す。
  - `POST /api/evaluations/artifacts/:id/reviews`: 人間の確認記録（`confirmed` / `held` / `dismissed` と根拠）を、評価Artifactを親とする `ocr_evaluation_review` Artifact（`origin='human'`・`run_id=NULL`・`edited_by` はDBのみ）として追記する。評価Artifact本文は更新しない。閲覧不可・memberは404、researcher/owner以外の操作や存在しない指摘IDの指定も拒否する。

### 製品統合の実測結果（2026-12-28）

検証専用の隔離PostgreSQL 17.12コンテナ（`127.0.0.1:55436`）上の専用DB `siso_qa07_product` に製品Drizzleマイグレーション・Graphile Workerスキーマ・`permissions.sql`・`register-ocr-job.sql` を適用して実行した。開発用DB（55433）は使用していない。NitroはVite経由で実プロセスを起動し、HTTPのDB接続URLとWorkerのTask Poolの双方に `-c role=siso_app` を設定した。実NDLOCR推論や実外部AI送信・課金は行わず、原典は検証用の合成PDF、OCR成果はXSD検証済みのALTO変換器で作成したペア、評価応答はモックProviderを使用した。

| コマンド | 結果 |
| --- | --- |
| `SISO_QA07_DB_URL=postgresql://...@127.0.0.1:55436/siso_qa07_product node --test src/evaluation/product.test.ts`（`apps/server` から実行。DB未指定時は単体テスト1件のみ実行しE2Eをskip） | 6テスト（単体1＋E2E親1・サブテスト4）すべて通過（約50秒）。下記の内訳を実測。 |
| 内訳1: 入力生成→制限ロールJob登録→Graphile Worker→HTTP取得 | 通過。偽装 `imageBase64`/`text` の拒否、別版・別Runの拒否、範囲外・存在しない行の拒否、実切り抜きと送信ペイロードのハッシュ一致、部分疑義・判読保留・位置未確定・来歴の取得、`runs.result` とArtifactに画像Base64がないこと、既存 `GET /api/runs/:id` での内部記録非公開を確認。 |
| 内訳2: HTTP認可 | 通過。未認証401・memberの閲覧不可404／実行不可403・別版・別OCR Run・別史料クエリ参照404・不正UUID／`ocr_alto` ID 404・オーナー限定別史料の所有者200／非所有者404・同一Cookieでの権限剥奪後404と復旧200・利用停止後の既存セッション401を確認。 |
| 内訳3: Worker（制限ロール） | 通過。開始時権限剥奪で成果0・送信0、HTTP取消後の実行拒否、送信中の取消競合で成果未確定・判明費用のみ精算、送信直前の許諾失効で送信0・予約返却・精算0、`unknown`→再試行で `reconcile` による再送0・成果1・精算1・完了後再投入の冪等性、予算不足で送信0を確認。独立レビュー後に追加したケースとして、`unknown` 後の取消でも再試行時に照合・精算（lost時は予約返却）され成果は残らないこと、`application/octet-stream` かつ大文字 `.PDF` ファイル名の原典を既存OCRと同じくPDFとして処理できることを確認。 |

独立レビューでの指摘を受けて適用した堅牢化:

- `unknown` で `send_pending` と予約が残ったRunを取消した後も、再試行では `reconcile` と費用確定（判明時は精算、lost時は予約返却）を実行し、成果登録のみ抑止する（取消前に早期returnして予約が滞留する問題の解消）。
- AI応答の所見に含まれる領域外 `rect` は領域全体を `invalid_response` にせず、その所見の `rect` を外して `reportedRect` へ退避する。位置未確定の申告位置を確定座標にしない方針を厳密に守りつつ、同じ領域の正常な所見を保持する（`poc/ocr-qa/results.ts` も同じ実装を再エクスポート。QA-06の15件回帰が通過）。
- 原典のPDF判定を既存OCR受付（`mimeType === 'application/pdf'` または `.pdf` 拡張子、大文字小文字不問）と一致させた。
- Manifestに `promptVersion`（`qa07-product-mock-v1`）を保持して公開来歴にも出し、`payloadHash` は実際にモックへ渡す正規化済みペイロード全体のSHA-256とした。
- `worker/index.ts` の既定モックを副作用のない `src/worker/evaluation-mock.ts` に切り出し、同一プロセス内の完了応答を `transferId` で保持して成果確定前の停止からの再開で `reconcile` 復元できるようにした（プロセス再起動で履歴がない開発用モックの未照合分のみ `lost` で予約を返却）。
- Context索引 `INDEX.yml` に承認済み詳細設計 `SLICE-DESIGN` を追加したため、`scripts/context-resolver.test.ts` の文書数期待値を28から29へ更新した。
| 内訳4: 校訂・採用との分離 | 通過。評価Artifactへの `revisions`（400 `INVALID_BASE_ARTIFACT`）と `adopt`（400 `INVALID_ARTIFACT_KIND`）を拒否、`current_version` 不変、確認履歴の追記・取得と `isOwn` のみの公開、評価・OCR・原典・既存本文のMD5/SHA不変。人間が確認後に基礎 `ocr_alto` へ既存の `revisions` で校訂する正規経路は201で動作。 |
| `.data/ocr-env/Scripts/python.exe -m unittest discover -s lib -p 'test_ocr*.py'` | 11件OK＋合成PDF OCRスモーク成功（`lib/test_ocr_evaluate_input.py` の3件を含む。座標往復・外側目印による画素無変更・回転90°・各種不整合拒否）。 |
| `SISO_QA06_DB_URL=.../siso_qa06_poc node --test poc/ocr-qa/evaluation.test.ts poc/ai/pipeline.test.ts poc/ai/versioned.test.ts` | 15件通過（`poc/ocr-qa/results.ts` は `readEvaluation` を `src/evaluation/results.ts` の実装へ再エクスポートするよう整理）。 |
| `node --test src/ocr/subprocess.test.ts`・`pnpm test`（13件）・`pnpm context:validate`・`pnpm context:test`（12件）・server/web typecheck・`pnpm --filter @siso-den/web build` | すべて通過。 |

再現手順: ローカル専用のPostgreSQL 17に空のDB `siso_qa07_product` と初期化用の管理者接続URLを用意し、管理者権限で `siso_qa07_login` ロールを作成・`siso_app` をGRANTする（テスト内でも冪等に作成する）。`apps/server` ディレクトリで `SISO_QA07_DB_URL` に管理者URLを設定して `node --test src/evaluation/product.test.ts` を実行する。テストはURLのホストがlocalhost・DB名が `siso_qa07` 始まり・クエリ文字列なしの場合だけ実行し、対象DBの `siso`・`graphile_worker`・`drizzle` スキーマを再作成するため、開発DBには絶対に指定しない。`SISO_QA07_DB_URL` が無ければテストはskipされる。なおテスト内でViteの起動に `--bypass-lock` を付けており、同一チェックアウトで別のVite開発サーバーが動いていても衝突しない。

### 依然未達・実Provider接続に残る条件

1. **実Provider接続・実課金（今回の範囲外・未実施）**:
   - 実ProviderのAPIクライアント・通信アダプタ・実送信タイムアウト制御は未実装。現在の接続口は `EvaluationMockBoundary` で、製品標準では無通信のローカルモックのみ。
   - AI-Hの実データの権利版・Provider版の管理と、利用者による送信許諾の証拠（どの史料・どの版・どの宛先に送信許諾したかの永続台帳）は未実装（現在の `maySend` はモック側の許諾返値と `rightsVersion` の一致確認）。送信前記録のコミット後〜実HTTP送信の間で許諾失効が起きた場合の通信レベルの遮断保証も、実ネットワーク接続での検証が残る。
   - AI-Iの料金根拠（モデル別のトークン・画像料金表とその版管理）、実ProviderのUsage取得による照合、結果不明のまま滞留した予約の運用回収、再試行上限到達時の通知・運用手順が未実装・未検証。
   - 実史料の外部送信には別途、利用者の明示的な送信許可と権利・利用条件の確認が必要。
2. **製品Workerの運用配置**: 検証ではGraphile本体の接続に管理者（スキーマ作成者）URLを使い、業務SQLを `siso_app` と分離した。製品運用で使うWorker専用DBロール（AUTH-15/16の範囲）の権限確定、`register-ocr-job.sql` のデプロイ適用手順への組み込み、OSの実SIGKILL／電源断からの強制終了復旧とロック残存ジョブの回復は未検証（今回の再試行検証は `unknown` 応答と例外スローに基づく）。
3. **評価対象・品質面**: 評価対象の指定は手動（行IDまたは矩形指定）であり、OCR成功からの自動評価起動は設計通り範囲外とした。ルビ・割注の帰属、実史料に対する検出精度、独立校合済み参照を用いたCERの算出、UIからの閲覧・確認操作（UI実装自体も今回の範囲外）は未実施。`ocr_evaluation` と `ocr_evaluation_review` を `artifacts.kind` で保持する方式はDB追加を避けるための現段階の実装であり、正式な物理表現の承認（Wiki正本での種別・契約の位置づけ明記）は別途確認事項として残る。
