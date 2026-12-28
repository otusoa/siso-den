# AI現代語訳

現行機能は合成本文3段落に対して固定結果を返す同一プロセス内のモックです。一般史料の翻訳・用語解説、翻訳用Provider連携は未実装です。実Provider・実史料での翻訳品質は未検証です。

## 画面と入力

`/ocr-review?id=<史料ID>` の「AI現代語訳」を開きます。初期選択は最新の正式採用本文です。版を変更するか、「保存済みの校訂版を草稿として指定する」を選び、未採用の校訂版を選択できます。選んだ段落の原文を確認して実行します。

空行で本文を分割し、空白を除いた空段落は除外します。対象の前後各1段落を補助文脈として渡す設計で、前は末尾、後は先頭を最大8,000文字に切ります。モックは対象段落だけを照合します。

履歴は新しいRun順です。待機・実行中はパネルを開いている間に約2秒おきに更新し、手動でも更新できます。成功した項目を開くと原文、訳文、補足、不確実性、解釈上の注意、参照版、モデル、Run・Attempt・成果IDなどを確認できます。

## API

翻訳APIは有効なBetter Authセッションと史料の閲覧権限、校訂可能な研究者またはオーナー権限を要求します。停止中のアカウントは利用できません。

| メソッド・パス | 入力 | 成功レスポンス |
| --- | --- | --- |
| GET `/api/sources/:id/translations` | クエリなし | 200 `{ enabled, editions, history }`。版は `{ id, draftVersion, adoptedVersion, createdAt }`、履歴は `{ run, artifactId, result }`。成果確定前または失敗時は成果IDと結果が null |
| GET `/api/sources/:id/translations` | `artifactId`（UUID）、`mode`（`adopted` が既定、または `draft`） | 200 `{ paragraphs: string[] }` |
| POST `/api/sources/:id/translations` | JSON `{ artifactId, mode?, paragraph }`。段落は0始まりの非負整数、未知キーは拒否 | 202 `{ runId }` |
| GET `/api/runs/:id` | Run UUID | 200 Run DTOと `attempts`。翻訳Attemptの内部 `result` は null |
| POST `/api/runs/:id/cancel` | Run UUID。閲覧・校訂権限を持つ作成者またはオーナー | 200 Run DTO。取消済みなら現在の状態を返す。成功・失敗など終了済みは409 `RUN_NOT_CANCELLABLE` |

版には同じ史料の `ocr_revised` を指定します。採用モードは紐づく `source_revisions`、草稿モードは未採用Artifactの保存済み本文を読みます。本文は最大500,000文字、実行対象は最大8,000文字です（JavaScriptの文字列長）。GETの `enabled` はWebプロセスでのモック設定を示します。

エラーは `{ error: { code, message } }` です。入力形式は400 `INVALID_REQUEST`、セッションは401 `UNAUTHENTICATED`、権限不足は403 `FORBIDDEN`、許諾不足は403 `TRANSLATION_NOT_PERMITTED`。史料やアクセスできる対象が見つからなければ404 `NOT_FOUND`、POSTの版・段落が使えなければ404 `INPUT_NOT_FOUND`。翻訳ルートの他メソッドは405、設定不足とモック無効はそれぞれ503 `NOT_CONFIGURED`、`MOCK_DISABLED` です。Job登録のDB例外ではトランザクションがロールバックされます。受付後の失敗はRun状態とAttemptの `outcome` に反映されます。

## Run・Attempt・Artifact

1. POSTは `kind='translate'` のRunを作成し、同一トランザクションで `siso.register_translation_job` を呼びます。Graphileに渡すのはRun IDのみです。Jobキーは `translation:<runId>`、最大3試行です。
2. Runは入力版番号、校訂Artifact ID、モード、段落番号、本文全体のUTF-8 SHA-256、モデル名 `local-translation-mock-v1`、プロンプト版 `modern-ja-v1` と指示文ハッシュを保持します。実行時は固定版を再読込して照合します。受付後に草稿が採用されても、固定された草稿本文を参照します。
3. `translation:run` はRun行をロックし、予算予約と `seq=1` の準備Attemptを紐づけて `running` にします。例外の再試行では既存の準備Attemptと予約を使います。終端Runは処理を終え、成功時には精算・成果INSERT・状態更新を同一トランザクションで確定します。
4. 成果は既存の `artifacts` に `kind='translation'` として追記します。親は校訂Artifactで、本文・訳文・補足と、版・ハッシュ・モデル・プロンプト・前後文脈の有無・Run/Attempt・権利版ID・生成時刻を保存します。新たに実行すると別Runになり、過去の成果と履歴を保持します。翻訳追加に伴うDBテーブル・カラム変更はなく、既存Artifact基盤を再利用しています。既存DBにはジョブ登録・回収関数のSQL更新が必要です。
5. 利用者取消は `pending` / `running` を対象とし、準備Attemptを終了して予約を返却します。Worker停止による中断はGraphileの再試行に委ねます。最終試行の例外は `retry_exhausted` で終了します。強制停止などでその処理が走らなかった場合、毎分の `translation:recover` が、ロック解除済み・試行上限到達・同じRunに実行可能な別Jobがない `running` Runを再確認し、失敗確定と予約返却を行います。

## AI-H/Iと実行前の確認

AI-H/Iで扱う権利・送信判断と予算の管理に、C2の権利評価・予算台帳・送信判断記録を再利用しています。管理下のローカル処理でも、対象史料に目的 `translation`、実行先 `local-translation-mock-v1` を明示した根拠付きの許諾が必要です。由来Artifactも含めて実効権利を評価し、未許諾、期限切れ、禁止、権利グラフ不整合、モックで確認できない条件があれば拒否します。

Workerでは準備時に権利版IDを記録します。実行トランザクションで入力・実行者・許諾と準備時の記録を照合し、実行前の `transfer_decisions` にペイロード等に基づく文脈ハッシュを残します。モック呼出し直前に権利版をロックして再判定します。許諾や版が変わった場合は許可記録をロールバックし、拒否記録を確定します。この記録と成果はモックと同じDBトランザクション内で扱います。

専用予算から1セントを予約し、実行前に予約・予算枠・設定IDを再確認します。成功時は0セントで精算し、失敗・取消・回収時は予約を返却します。モック無効、権限喪失、入力やプロンプトの不一致、許諾不成立、予約・記録不整合、予算不足では実行を成立させません。通信・課金は発生しません。

現行のProvider Profile・DTOは `ocr_evaluate` 専用です。翻訳用Provider統合は別工程です。C2のHTTP送信とleaseによる回収はOCR評価向けのローカルstub経路です。

参照実装と手順。[翻訳API](../apps/server/src/api/sources/%5Bid%5D/translations.ts) · [翻訳Task](../apps/server/src/worker/translation-task.ts) · [ジョブ登録SQL](../apps/server/src/db/register-ocr-job.sql) · [起動・環境変数](operations.md) · [テスト](../test/README.md)
