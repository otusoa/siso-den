# 第1期再設計・OCRの引き継ぎ

## 現在の再開地点

### 最新の作業引き継ぎ（2026-12-29・OCR実行ライフサイクルと状態復元）

`feat/ocr-ui`（基点HEAD `33e7bfb`）で、OCR実行状態のサーバー復元・二重Run防止・実ページ進捗表示を実装した。**すべて未コミット・未push**（コミット禁止指示のため）。設計の状態遷移・権限・Artifact不変性は変更していない。

- 実装の詳細・API/DTO・DB差分・検証済みと未完了の正確な区分は **[docs/ocr-run-lifecycle.md](../ocr-run-lifecycle.md)** を参照すること。
- 要点: `GET /api/sources/:id/runs` 追加／`POST` の同一原典・版・ページ範囲アドバイザリロックによるアクティブRunの200返却／`runs` への `progress_current`・`progress_total` 追加（`0004` マイグレーション）／`sources.vue` の `ocrQueued` 廃止と1.5秒ポーリング／`unknown` は自動再送なしの2段階確認による再実行ボタン／実処理ページ数によるプログレス表示。
- 型検査・Webビルド・単体回帰19件・既存回帰（`source-registration.test.mjs` 1件、`product.test.ts` 13件合格2スキップ）は最終コードで合格済み。新規の全項目ライフサイクルE2E（`apps/server/src/runs/ocr-lifecycle.test.mjs`）は**途中までの各項目は個別に通過しているが、最新版の完走合格はまだ無い**（利用者の区切り指示で最後の実行を停止した）。次回は並行ビルド・ソース編集をせずに最後まで完走させること。
- 手元の開発DB（`127.0.0.1:55433/siso`）には `init.sql` 初期化でマイグレーション履歴が空のため `0004` の `ADD COLUMN` 文だけを直接適用済み。手元用のOCR Workerはロール分離（Graphile=`siso_migrator`、業務SQL=`siso_app`、`SISO_WORKER_APPLY_MIGRATIONS=false`）と `--experimental-transform-types` でバックグラウンド起動中（終了させる場合は当該 `node` プロセスを停止）。

以下の古い記述は当時のスナップショットであり、現在地の判断には使わないこと。

## 以前の再開地点（当時の記録）

当面は[Track A](../roadmap-development.md)のOCR品質評価を優先する。[OCR-QA-10](../ocr-qa-10.md)の合成標本によるA/B比較は完了した。設計正本は[Outlineのロードマップ](https://outline-wiki.pitamai.com/doc/1ai20261227-yS95lsx0ft)、既存INTグループの証拠と残条件は[PoC進捗の照合](../poc-progress-reconciliation.md)。

### OCR評価・人間校訂統合 Phase 4

- 読み候補は研究者が選んだ校訂範囲にプレーンテキストとして転記する。ルビ・割注・縦中横との重なりや書記素の途中の境界では転記を止める。転記は本文の編集履歴に1操作として追加し、直近の転記前後を差分で参照できる。
- Web本番ビルドの500 kB超チャンク警告を品質確認項目として記録する。最適化の要否は配信サイズと実測に基づいて判断する。

### OCR-QA-10完了後の引き継ぎ

- Qwen・KimiのA/B各1回、計4回はHTTP 200・JSON契約合格。Provider報告額は計$0.1481492、隔離台帳17セント・予約残0。実史料の外部送信は0件。各条件1回の合成標本であり、改善の再現性や実史料の性能を示すものではない。結果とGit管理外の記録への参照は[OCR-QA-10](../ocr-qa-10.md)を参照する。
- Kimiは高信頼スクリーニング候補、Qwenは低コスト一次スクリーニング候補という暫定位置付けを維持する。モデルの正式採用や[AI-D8](https://outline-wiki.pitamai.com/doc/ai-d8-fnNfrcgOdC)の自動ルーティング方針・設定の変更は行っていない。
- 次の製品開発候補は、OCR評価結果を原典と並べて確認し、人間による校訂・採否へつなぐこと。既存の校訂UI・版管理を確認し、未実装の評価接続や未検証の条件を区別する。
- 未検証: 他フォント、別の合成史料、許諾済み実史料での評価方法、IVSコードポイント保持の機械的検査、人間による独立校合、AIの根拠説明と画像内容の一致。画像上の字形判定と、不可視コードポイントの保持検査は別に扱う。

以下のQA-07の記載は当時の引き継ぎ記録であり、作業ツリーや製品接続の現況を示すものではない。QA-08以降の隔離実験での実Provider通信と、製品Workerでの実Provider連携は区別する。

> **2026-12-28 OCR-QA-07 製品統合の引き継ぎ（未コミット作業）**: `feat/ocr-ui` の作業ツリーに、原典・`ocr_raw`/`ocr_alto` からのサーバー側評価入力生成（`lib/ocr_evaluate_input.py`・`src/evaluation/input.ts`）、`ocr:evaluate` Task・`siso.register_ocr_evaluation_job`・専用評価HTTP API（`/api/evaluations/...` と `POST /api/sources/:id/evaluation-runs`）を実装済み。専用DB・`siso_app` 制限ロール・実Nitro/WorkerのE2E・単体テスト計6件、QA-06/AI PoC 15件、OCR Python 11件＋スモーク等が通過している。再開時は既存の変更を消さないこと（`git status` で差分を確認）。残課題と実測の再現手順は [OCR-QA-07 追記](../ocr-qa-07.md#2026-12-28-追記製品コードへの統合) を参照。要点は次のとおり:
> - 実Provider通信・実課金は未実装（モックのみ）。`worker/index.ts` の既定モックは `SISO_EVALUATION_MOCK_ENABLED=true` のときだけ許可する。AI-Hの実許諾台帳・権利版管理とAI-Iの料金根拠・実Usage照合・予約滞留の運用回収が残る。
> - 製品運用のWorker専用DBロール分離、`register-ocr-job.sql` の適用手順への組み込み、OSの強制終了からの復旧は未検証。UI・ルビ割注帰属・実史料の検出精度と独立校合による精度評価も未実施。
> - `decisions.yml` とDBマイグレーションは変更していない。`ocr_evaluation` / `ocr_evaluation_review` を既存 `artifacts.kind` に置く現行表現の正式承認と、Wiki正本（Outline）での評価契約の追記要否は利用者に確認すること。

1. 再開時にHEAD・作業ツリー・Wikiの最新版・`pnpm context:status`を確認する。登録済みPoCを実施する場合は対象IDのManifestを用意する。OCR-QA-01は設計タスクの識別子なので、既存PoCとして登録済みの扱いはしない。
2. 次の検証は既存のQA-01〜10の成果と未検証事項を確認して範囲を決める。許可が必要な実史料・外部送信・課金を切り分け、事前に判定条件を確認する。実測は対象ID・環境・入力版・証拠・未確認事項を対応付ける。
3. Track Bの作業は具体的な回帰・安全上の課題・Track Aの依存に応じて再開する。[組版・校訂UIの引き継ぎ](handoff-typesetting-ocr-editor.md)は該当領域の既存記録として参照し、当時のブランチ・未コミット状態・検証範囲は現行HEADで確かめる。

## 以前の引き継ぎ記録

> **【校訂UIの引き継ぎ 2026-12-27】** 組版・Tiptap校訂エディタ・差分表示を `/ocr-review` へ統合した当時の記録は **[handoff-typesetting-ocr-editor.md](handoff-typesetting-ocr-editor.md)** を参照する。

> 2026-12-27追記: 下記「製品RunとWorkerの接続は未実装」はその後解消した。製品接続前の3点（起点・入力と成果契約・認可／原子性／取消）を利用者が承認し、詳細設計を改訂のうえ機能4の製品API・`ocr:run` Task・`siso.register_ocr_job` を実装し、ローカルでE2E検証済み。現在の手順と残条件は `README.md`「機能4（OCR）の製品APIとWorker」および `docs/phase-1-poc.md`「製品APIへの昇格と追試」を優先して読むこと。

対象は `refactor/siso-den` の `e845ab0`（実OCRとWorker停止の結合検証）時点。機能1〜3の製品APIと最小閲覧画面を実装済み。機能4のOCRは `INT-T07` と `QUEUE-09` のPoCまで進み、製品RunとWorkerの接続は未実装。

## 再開時に読むもの

1. [AGENTS.md](../../AGENTS.md)、[AI Contextの使い方](README.md)、[Outlineの状況把握マニュアル](https://outline-wiki.pitamai.com/doc/ai1-PNe7gShRWP)。
2. [ロードマップ](../roadmap-phase1-redesign.md) §3〜4、[垂直スライス詳細設計](../design/vertical-slice-detailed-design.md) §1.3、§2、§3.4、§4、§5。
3. [Phase 1 基盤PoC](../phase-1-poc.md) の `INT-T07`、`QUEUE-09`、製品APIへの昇格記録。ロードマップ §8 の現在地は旧スナップショット。

```sh
git status --short --branch
git log -5 --oneline
pnpm context:validate
pnpm context:status
```

`INT-T07` のManifestがなければ `pnpm context:prepare INT-T07` を実行し、`pnpm context:sync` で必須Wiki原典を取得する。参照の優先順と鮮度はManifestで確認する。Outlineを設計の正本とし、INT-Cの追加研究A案と、技術の正式採用・PoCの状態を区別する。

詳細設計 §1〜5 と製品機能主導方針は、今回の作業中に利用者がチャットで明示承認した。Wiki起案への承認記入や、PoC総合ガイドの進行図の変更は行っていない。製品実装に関わる既存記述の不一致は、利用者に確認して解消する。

## 実装と検証の到達点

| 範囲 | 到達点 | 残り |
| --- | --- | --- |
| 機能1・2 | オーナー限定の史料登録・原典保存を実装。初期版と同時登録、重複時の一時ファイル削除、DB挿入失敗時の孤立ファイル防止をHTTPで確認 | 本番運用やバックアップの全条件は未検証 |
| 機能3 | ロール別の一覧、版固定の本文、認可付き原典ストリーム、独立したログイン画面を実装。ローカル開発DBとEdgeで実ログインから本文表示まで確認 | 原典画像を画面から開く導線は未実装 |
| INT-T07 | 許可済みPDFの16ページ目で、NDLOCR-Lite 2.0.0のCUDA実行、座標復元、目視採字356文字のCER、ALTO 4.4への行単位変換を確認 | 実史料1ページの予備値。独立校合、ルビと親文字の対応、割注内の論理順、外部ビューア、正式採用判定は未完 |
| QUEUE-09 | 合成Pythonで子孫停止・出力上限を5件検証。Linux・隔離PostgreSQL上で実NDLOCR-Lite CPUとGraphile Workerの結合テスト1件が通過。初回推論後の待機中に `stop()` を起こし、PIDと一時出力の消滅、Runの `cancelled`、成果未登録を確認 | 実推論呼び出し中の中断、Windows、製品Workerでの停止、強制終了後の再開は未検証 |

PoCの入口は [OCR座標・CER](../../lib/test_ocr_coordinates.py)、[ALTO](../../lib/test_ocr_alto.py)、[子プロセス停止](../../apps/server/poc/jobs/ocr-subprocess.test.ts)、[実OCRとWorkerの結合](../../apps/server/poc/jobs/ocr-worker.test.ts)。最後の結合試験は `e845ab0` で記録済み。再現にはLinux、検証専用の空DB `siso_queue09_poc`、CPU版NDLOCR-Liteとv2モデルが必要。PoCコードと検証データの扱いは[PoC記録](../phase-1-poc.md)を参照。

## 次の実装前に確定すること

1. **OCRの起点**。詳細設計 §3.4 には研究者・オーナーによる `POST /api/sources/:id/runs`、§4 には原典確定時の自動登録がある。初回OCRと再実行をどう扱うか、Runを作るタイミングを確定する。
2. **入力と成果の契約**。Runは入力版を固定する。版に原典が複数ある場合の入力の範囲、原典参照、NDLOCRの生出力とALTO候補の保存方法を確定する。既存の `lib/ocr.py` の保存結果はページ番号と本文のみ。座標を保持する製品経路には生出力が必要。
3. **認可・原子性・取消**。Jobのペイロードは `{ runId }` のみ。実行前と成果確定前に主体の権限を再評価し、Run作成とJob登録を同一トランザクションにする。停止時のRun状態と成果未確定を検証する。既存の確定本文は人間による採用（機能5）で更新する。

この3点の既存決定をOutlineとコードで照合し、未決定の起点や成果契約が残れば実装前に利用者へ確認する。実史料の検証許可は、今回指定されたPDFのローカルOCRに対して得ている。外部AI送信や課金は別途確認する。

## 同じPCでの環境

- リポジトリ直下の `pnpm dev` でVue SPAとNitroが同時起動する。引き継ぎ準備時は `127.0.0.1:5173` に開発サーバーがあり、製品開発DBのComposeも稼働中だった。二重起動のViteロックを回避するため、既存プロセスを先に確認する。
- ローカル開発用の `.env`、オーナー、確認用の合成史料1件は同じ環境にある。移行先では[README](../../README.md)に従って設定する。資格情報の値、OCR生出力、DB、キャッシュは共有文書やGitへ追加しない。
- 同じチェックアウトでは `.data/ai-context/INT-T07-review.json` と目視採字の `.data/ai-context/INT-T07-page16-body.txt` を参照できる。これらはGit管理外。別PCではWikiを取り直し、正解データや許可済みPDFが必要な場合は利用者に確認する。
