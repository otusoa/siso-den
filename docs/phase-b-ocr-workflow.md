# Phase B：OCR校訂ワークフロー改善の記録と Phase C 事前調査

対象ブランチ: `feat/ocr-ui`。API・DB・DTO・評価スキーマ・依存パッケージの変更は行わず、Phase A（A-1 系列混入防止・A-2 未保存保護・A-3 モック候補転記制限）の契約とテストを維持する。

## 1. 実装した改善

- **B-1 最新OCR系列の初期選択と表示**: URLに `artifact` 指定がない場合、`outputVersion` → `seq` が最大の最新 `ocr_alto` を `router.replace` で選ぶ（`pickLatestAltoId`）。明示された `artifact` は上書きしない。上部に「選択中のOCR系列」と「編集の基礎になっている校訂」版を常時表示する。
- **B-2 読み候補の転記改善**: 転記結果を `insert`（カーソル位置への挿入）と `replace`（選択範囲の置換）に分け、メッセージとエディタ公開の `transferTargetLabel` で明示する。挿入直後にカーソルを動かさず同じ候補を再押下した場合は重複挿入を拒否する（`isDuplicateInsertion`）。文字入力・カーソル移動・読み込みで重複判定用の記録は解除される。書記素境界・ルビ/割注/縦中横マーク重なり・モック候補転記禁止の既存防御は変更していない。
- **B-3 所見確認の連続操作**: 既存の `POST /api/evaluations/artifacts/:id/reviews`（`judgment: 'confirmed' | 'dismissed'`）を再利用し、「確認（採用）して次へ」「却下して次へ」を追加。保存が確認履歴の照合（`reconcileReview`）で確認できたときだけ次の未確認所見（現在位置の後ろから折り返し検索）へ選択を進め、判断セレクトへフォーカスする。保存に失敗・未確定の場合は現在位置に留まり、`pendingReview` 時の再取得導線も維持する。「次の未確認所見へ（記録せず移動）」ボタンは自動POSTを行わない。移動時には原典側にも `locate` を通知する。
- **B-4 根拠入力の補助**: 現行契約は `evidence` が trim 後1〜2000字必須（`recordEvaluationReviewRequestSchema`）。初期値は従来どおり空欄のままとし（所見別下書き保持の契約を壊さない）、「確認の定型文を入力」「却下の定型文を入力」で編集可能な文章を下書きへ入れられるようにした。連続確認ボタンが根拠を必要とする場合、空欄時は判断そのものを記述する既定文（原典照合済み等の未確認の事実を含まない）のみを使う。
- **B-5 原典との照合**: 所見詳細の座標値・領域IDを `<details>` の「技術情報」へまとめる。原典ビューアでは、既存の原典ハッシュ・寸法・renderScale 一致確認（`evaluationMatches`）を通る場合に限り、選択所見の親region矩形を破線の補助枠で表示し、所見自身の検証済み `rect` がない場合のズーム位置にも使う。所見への移動時に `locate` でページ・原典タブへ追従させる。

## 2. 見送った改善・後送り

- **対象文字列の自動選択（B-2）**: 見送り。AI所見の `range` は領域テキスト内のコードポイント位置であり（全体テキストのオフセットではない）、現行プロンプト（`providers/bridge.ts`）は `range`・`rect` を省略させている。エディタ全文の位置へ変換すると誤文字列の置換・書記素/マーク範囲の崩れのリスクがあるため、Phase Bでは手動選択に留める。
- **OCR系列のDB来歴統合・評価スキーマ変更・`variant` 追加・実Provider接続・実行画面・大規模UI再設計**: 指示どおりPhase C以降または独立設計へ回す。
- **画面幅の大規模再設計**: 実施しない。既存の3ペイン幅調整・モバイル切替と、所見コンテナクエリの2カラム切替を維持する。

## 3. 検証結果

- `node --test test/phase-b-workflow.test.mjs test/phase-a-safety.test.mjs test/typesetting-model.test.mjs`: 17件すべて通過（Unicode・IVS・書記素テスト含む）。
- `pnpm --filter @siso-den/web typecheck`: 通過。
- `pnpm --filter @siso-den/web build`: 通過。
- `node --experimental-transform-types test/phase-a-safety-ui-e2e.mjs`: 17件すべて通過（隔離DBを自動作成・削除）。
- `node --experimental-transform-types test/phase-b-workflow-ui-e2e.mjs`: 7件すべて通過（最新系列初期選択・明示URL尊重・挿入/置換・重複挿入防止・連続確認と根拠・未確認移動の非自動POST）。外部通信はブラウザ遮断とサーバー設定の両方で禁止し、モック評価機能も無効化。

## 4. Phase C（Web上でのOCR・AI評価実行の統合）の事前調査

この節はPhase B時点の調査と後続提案です。現在の製品C1評価Workerはローカルモック固定で、C2はローカルstub専用です。以下の実Provider設定の記述は当時の調査記録として参照してください。[現行の起動・環境変数](operations.md) · [翻訳の許諾と実行経路](ai-translation.md)

### 4.1 再利用できる既存基盤

- **史料登録・原典**: `POST /api/sources`（オーナー）・`POST /api/sources/:id/originals`・原典プレビュー配信（`originals/[fileId]/preview`）と `sources.vue` 系の画面基盤。
- **OCR実行**: `POST /api/sources/:id/runs`（`inputVersion`・`originalFileId`・任意の `pageFrom`/`pageTo`）。ページ数上限検証、`siso.register_ocr_job` によるRun作成とJob登録の同一Tx、`canRequestOcr` 認可が済んでいる。Workerの `ocr:run` Task も稼働する。
- **Run状態・取消**: `GET /api/runs/:id`（attempts付き、`ocr_evaluate` の内部 `result` は非公開）、`POST /api/runs/:id/cancel`（`canCancelRun` 認可、pending/running のみ条件付き更新、既に cancelled なら冪等）。
- **AI評価実行と進捗**: `POST /api/sources/:id/evaluation-runs`（画像・文字列・座標の構成はサーバー側で生成し、クライアント入力はID・ページ・対象指定のみ）。`startProductEvaluation` は重い切り抜き生成をTx外で行い、権限再評価・固定入力ハッシュ再照合・Run登録・`siso.register_ocr_evaluation_job` を同一Txで行う。`GET /api/evaluations/runs/:id`（`usageUnits`・`costCents`・`failureCode`・公開Manifest）と `GET /api/sources/:id/evaluation-runs`（履歴）が揃っている。
- **予算・送信許諾・Fail-Closed**: `siso.budgets` 存在確認、Workerでの予約（`reserveInTx`）・送信直前再確認（`authorizeReservedSend` / `maySend`）・拒否時の予約解放（`budget_denied` / `transfer_denied`）と権利版 `rightsVersion` の記録。実Provider送信は `SISO_EVALUATION_PROVIDER`（`moonshot`/`qwen`/`gemini`）・`SISO_EVALUATION_REAL_SEND_ENABLED=true`・`SISO_EVALUATION_ALLOWED_SOURCE_IDS` の許可リストをすべて満たす場合だけ有効になり、既定はローカルモックにFail-Closedする。
- **targets の構成材料**: `targets`（1〜50件、`lineId` か `rect` のどちらか一方＋`page`）は、既存の原典手動矩形選択（`manualRegion`）とALTO XML内の行IDから、API変更なしでブラウザ側で組み立てられる。
- **OCR完了→評価→校訂の遷移**: 成果確定後に `GET /api/sources/:id/artifacts` で `ocr_alto` が現れ、評価成果は `evaluationArtifactIds` と `GET /api/evaluations/artifacts/:id` から取得できる。`/ocr-review?id=...&artifact=...`（B-1で最新系列・明示URL双方対応）へ直接遷移できる。

### 4.2 追加設計・確認が必要な事項（Phase Bでは未実装）

1. **進行中OCR Runの一覧取得APIの不在**: `GET /api/sources/:id/runs` が存在せず、再読み込み後や別端末から「実行中・未完了のOCR Run」を追跡するには、完了済み成果だけではRun IDを把握しにくい（`GET /api/runs/:id` はRun ID既知のときのみ）。OCR Run一覧取得の追加、または同等の再開導線の設計が必要（契約追加は独立承認事項）。
2. **`budgetId` の発見手段と予算残高の提示**: 評価開始に必須の `budgetId`（UUID）をブラウザが知るAPIがない。`siso.budgets` の残高・予約額を見せるのか、用途別の固定/サーバー既定予算とするのかは課金・予算管理の方針決定が必要。
3. **実Provider送信とモック候補転記の整合**: 既定では評価はモックになるが、Phase A の A-3 によりモック評価の候補は校訂へ転記できない。ブラウザ完結の「評価→候補転記」を成立させるには、許可リスト対象の実史料で実Provider送信（`REAL_SEND_ENABLED`・`ALLOWED_SOURCE_IDS`・AI-H許諾）を行う運用設計が必要。
4. **AI-H 実許諾台帳・権利版管理**: `maySend` と `rightsVersion` の枠組みはあるが、実許諾台帳と権利版の管理・史料単位の外部送信同意の確認導線は未完（既存引き継ぎの残課題どおり）。許可リストに無い一般史料の送信可否判断をどこで行うかが課題。
5. **評価開始POSTの同期処理時間と多重クリック**: `POST /evaluation-runs` は切り抜きPythonプロセス（最大120秒タイムアウト）をHTTPリクエスト内で待ってからRunを登録する。ブラウザUIは長時間の受付中状態の明示・二重送信防止・通信切断時の結果不明表示が必須（202で非同期受付へ変えるかは契約変更＝独立承認）。同一入力への実行中Run重複防止の仕様も明示されていない。
6. **取消・再試行の挙動統一**: `/api/runs/:id/cancel` はDB上の `status` を `cancelled` にするが、実行中プロセス・Provider呼び出しの即時中断（`helpers.abortSignal`）との対応や、実Provider経路で例外時に自動再送せず保守的に失敗終端にする方針（`evaluation-task.ts`）との整合を、ブラウザの再試行操作と混同しないよう設計する必要がある（再試行＝新Run作成＋課金再確認）。
7. **予約滞留・Worker専用DBロール分離・OBS**: 強制終了後の予約滞留回収、Worker専用DBロール分離、`register-ocr-job.sql` の適用手順組込み、AI-I の料金根拠・実Usage照合が残課題。ページ単位の細かい進捗率APIはなく、初期UIは Run `status`・試行回数・`failureCode`・費用記録の表示に留めるのが現実的。
8. **権限と画面導線**: 史料登録は `owner` のみ、OCR・評価・校訂は `owner` または `researcher`（`visibility=owner` は `owner` のみ）に限定されている。研究者画面に史料登録導線を出すと403になるため、ロール別の導線出し分けが必要。

### 4.3 推奨実装順序（Phase C詳細設計の入口）

1. **対象環境と送信方針の確定**（最初に承認を取る）: Phase C初期は「モック評価の確認まで（候補転記不可の明示）」とするか、AI-H許諾・許可リスト済み史料に限って実Provider送信とするか、`budgetId` の与え方を決める。
2. **実行対象・進捗APIの最小接続点整理**: `GET /api/sources/:id/runs` の追加要否、`budgetId` の扱い、Run状態・`failureCode`・費用表示の共通DTO利用範囲を確定（既存DTO・公開Manifestの再利用を優先）。
3. **史料・原典・OCR実行パネル（読み取りと起動・状態表示）**: 既存 `POST /runs` と `GET /api/runs/:id`・成果一覧へ接続し、二重送信防止・認可エラー表示を固める。原典手動矩形（`manualRegion`）とALTO行IDから `targets` を作る。
4. **評価実行パネル**: `POST /evaluation-runs` の長時間受付表示・多重起動防止・`GET /evaluation-runs`/`/api/evaluations/runs/:id` による状態ポーリングと予算・`failureCode` 表示から開始し、取消・新Runとしての再試行を後段でつなぐ。
5. **校訂画面への一気通貫遷移**: 評価成果の `ocrRunId`・`altoArtifactId` と `/ocr-review?id=...&artifact=...` の対応を検証し、Phase Aの安全性E2Eを回帰条件に保つ。最後に課金・権利・例外系の統合試験を行う。
