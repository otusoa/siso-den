# C2 統合PoC 中間証跡（S0〜S5・C2-PoC-10）

製品コード・製品マイグレーション・root/apps `package.json`・`pnpm-lock.yaml` は一切変更していない（`.data` 配下のgitignore済みディレクトリにのみVitest検証用パッケージを隔離導入）。

## S0（pass: 6/6）
- 専用Compose project `siso-c2-poc`、DB `siso_c2_poc`、network `siso-c2-poc_internal`（`internal: true`、接続コンテナはdb/stub/workerのみ、DB・stubのホスト公開ポートなし）。
- 各コンテナから外部公開IP `1.1.1.1:443` へのTCP接続が遮断され（`ENETUNREACH` または timeout）、デフォルトの外部IPv4経路なし。内部のstub/DB通信のみ到達可能。
- 業務ロール `c2_app` はArtifact本文・権利版・Preview不変列をUPDATE/DELETEできず、キュー関数を直接呼べない（42501）。`FOR SHARE`を使う既存コードと同じく `auth_user` の権限は製品 `permissions.sql` と揃えた。
- C1製品評価Task（`createLocalEvaluationMock`固定）は `MOONSHOT_*` 等ダミー環境変数が設定されていてもmock有効時はローカル成功・外部HTTP 0、mock無効時は `transfer_denied`・予約全額返却・外部HTTP 0。
- 証跡: `evidence/S0.json`、`evidence/s0-host-facts.json`。

## S1（pass: 9/9）
- `siso-canon-v1`：キーUTF-16順再帰ソート、配列順維持、安全な整数のみ（金額は整数セント・浮動小数拒否・-0は0）、`undefined`/`NaN`/`Infinity`/循環参照/非プレーンオブジェクト/孤立サロゲート拒否、Unicode正規化なし。
- digestプリイメージは `{ canonicalization: "siso-canon-v1", value }` を正準化した文字列。
- RFC 8785の代表ベクトル（キー順・制御文字エスケープ・非ASCIIリテラル・`-0`）とは一致するが、JCSが許す浮動小数を拒否し、かつversionエンベロープをハッシュするため**JCS完全準拠とは称さない**（文書 `docs/s1-spec.md`）。
- `previewDigest` / `payloadDigest` / `requestBodySha256`（実HTTPバイト列）を区別。
- H4 DTOは許可リスト項目のみを新規構築し、Evidence・URI・内部budget ID・秘密を含めずZod `.strict()` で拒否。H5は限定パターン検出で機密文字列自体を保存しない。
- 純粋PDPはallow/deny/unknown/exception/expired/conflict/mismatchを `outcomeKind` で区別し、史料内命令文をポリシー変更に使わない。
- 証跡: `evidence/S1.json`、`docs/s1-spec.md`。

## S2 / PoC-A（pass: 9/9）
- 史料→原典→OCR→翻刻→校訂→翻訳＋辞書の派生、親prohibit＋子permit全位置、複数親、unknown、Evidence不足・存在しない証拠Artifact参照、有効期限・reviewDueAt切れ、operation/purpose/provider/model/region/retention条件不一致をすべてdeny。
- ダイヤモンド合流を循環と誤判定しない一方、真の循環・欠損親はFail-Closed。
- 過去Runはv1の不変Revision IDを参照し、v2の禁止を発行後も旧版内容は書き換わらない。
- 実証された限界と発見したロジック欠陥（修正済み）:
  1. `artifacts.parent_artifact_id` は単一親しか持てず、第2親（辞書）のIDを来歴追跡で辿れない（実DB行で証明）。複数親には最小の関係表（または明示的エッジ集合）が必要。
  2. 適用対象外のルールしか存在しない場合に「適用0件」を `unknown` へ倒さずpermitになる欠陥を検出し修正。
  3. 親permitの `providerIds` を単なる非適用スキップにすると親のProvider制限が子で緩和される欠陥を検出し、Provider許可集合の**積集合**を取り積集合外をdenyするよう修正。
- 証跡: `evidence/S2.json`。

## S3 / PoC-B（pass: 7/9→7/7）
- Provider Profile RevisionはGateway運営主体と最終Providerの2主体を別条件として評価し、retentionを推論・監視・不正利用・cache/fileに分離。ZDR「対応」ではなく「有効化」を確認し、Provider名/model名からの条件推測をしない。
- `reviewDueAtMs` 切れ・根拠URI欠損・`unverifiedFields`残存はdeny。Profile登録はowner限定（researcher拒否）。
- `content_sha256` は `canonicalDigest(body)` を使うためPostgreSQL jsonbのキー順整形・文字列空白の影響を受けず読み戻しても一致。
- 実証: 既存 `createOpenAICompatibleAdapter` は戻り値 `modelId` に要求modelをそのまま返し、応答JSONの `model` を検査しない。そのため `responseModel` をすり替えたstub試験では「Adapter ok・要求modelを返すが、実wire上は別model」となり、Profile側の応答model照合追加でのみ検出できた。実費1セント相当はAttemptへ記録するが成果Artifactは確定せず、自動切替・追加HTTPは0。
- Secret scanでProfile・公開DTO・DB行・stub永続ログにダミーAPIキー値・Bearer値が0件。
- 既存 `validateBaseUrl` はHTTPを `127.0.0.1` / `localhost` / `[::1]` のhostnameリテラルのみ許可するため、Docker内部サービス名 `http://stub:8080` は拒否される（製品の安全策を弱めないため、S3/S5では注入transportと論理URL検査を分離）。
- 証跡: `evidence/S3.json`。

## S4 / PoC-C（pass: 9/9）
- Previewは `c2_poc.previews` に不変JSON＋`preview_digest` で保存し、列単位GRANT（消費6列のみUPDATE可）とBEFORE UPDATEトリガーの二重強制。`runs.result` は逆参照バックポインタのみ（書き換えてもPreview不変）。
- 10要素すべての変更・クライアントからの本文/Base64/digest/Provider/model/purpose/targets上書きを拒否（Confirm拒否・消費0・Run 0）。
- TTL 15分（期限切れ・期限境界拒否）。N=20並行Confirmは勝者1件のみ（Run/Job/予約/消費/台帳各1）、敗者全員409。
- 応答喪失時は自動POST再送せずGETで消費先Runを照合でき、同じIdempotency-Keyの再試行も同じRunのみ返す（別Previewへのキー流用は409）。
- Confirm rollback原子性を一時BEFORE UPDATEトリガーで実証：Consent消費直前の障害時に `c2_poc.register_transfer_job`（Graphile `add_job`）のジョブ行・Run・予約行・台帳行が全てROLLBACKされた（Graphile Job登録関数は同一Txに参加可能）。
- Run作成前の拒否は偽Runを作らず `c2_poc.decisions`（`run_id` NULL可・理由コード付き）に記録できた。
- 証跡: `evidence/S4.json`。

## S5 / PoC-D（pass: Vitest 11/11）
- 最終URL(origin/path/scheme/port/userinfo/末尾ドット/query)、method、許可header・Host偽装・CRLF・Bearer、実HTTP bodyバイト列hash、body内model、Gateway/final・Profile content digest、最終PDP(policyVersion一致・例外もdeny)を送信前に検査。
- 上記の全不一致とPDP deny/unknown/例外/版不一致はローカルstub受信0・Attempt `denied`・予約全額返却。
- 301/302/307/308は追従せず、副受信ポート8081の受信0件（8081累計delta=0をドライバが記録）。
- SSRF: private/loopback/link-local/metadata/ULA/IPv4-mapped(16進含む)/CGNAT/localhost名/末尾ドット/複数Aの一部禁止/数値IP表記を拒否。
- DNS rebinding: 注入resolverの1回目結果へ接続 `lookup` を固定し、2回目が別IP（実環境では存在しない `127.0.0.1`）を返す設定でも `resolver` は1回しか呼ばれず、実socketはピン留め先のstubへ到達。
- 順序を実装どおり実証: 事前記録commit → `dispatch_started` commit → socket開始。事前記録INSERTをDBトリガーで失敗させたケースは予約も全額返却しstub受信0。
- timeout・reset・送信中abortは `unknown`（費用 `uncertain`・予約額を保守確保・自動再送なし）、socket前abortのみ `failed_before_dispatch`＋全額返却で0件。
- 依存境界AST検査（既存TypeScript Compiler APIのみ使用、エイリアス代入 `const f = globalThis.fetch` や `obj['fetch']` も検出）で既存 `src` の非テスト `.ts` を走査し、境界 `guarded-http.ts` 以外の直接通信0件を確認。
- 証跡: `evidence/S5.json`。

## C2-PoC-10（pass: Vitest導入の簡潔検証。深掘りしない指定に従い1バッチで確定）
- 互換性一次根拠: npm公開メタデータ `vitest@5.1.2` `engines.node = ^22.12.0 || ^24.0.0 || >=26.0.0`、`peerDependencies.vite = ^6.4.0 || ^7.0.0 || ^8.0.0`（`peerDependenciesMeta.vite.optional: false`）。公式ガイド `https://vitest.dev/guide/` も Vite >=6.4.0 / Node >=22.12.0。現行 Node v24.19.0（コンテナv24.24.0）・Vite 8.4.5 と互換。
- 導入方法: `.gitignore` 対象の `.data/c2-poc-vitest-win` と `.data/c2-poc-vitest-linux` に `vitest@5.1.2`＋`vite@8.4.5` を固定インストールし、Linux側は `@rolldown/binding-linux-x64-gnu@1.5.1` 等のLinux bindingを明示追加してコンテナ `/vitest` へread-onlyマウント。PoCコンテナの `internal: true` は解除していない。製品5つのpackage.json/lockfileのSHA-256が導入前後で一致。
- 結果: Unit 14件pass、DB Integration（ファイル別fork PID・namespace分離・共有予算競合）pass、テスト失敗時にも `afterAll` cleanupが実行されexitCode=1になることを実DBで確認、意図的失敗でVitestの差分表示（Expected/Received）が出ることを確認。
- 実測時間（同一条件比較・小規模4件の代表node:test移行）:
  - ホストWindows: `node --test` 平均約945ms（968,1003,863） vs Vitest 平均約3,089ms（3112,3135,3019）
  - コンテナ内（9P bind mount越し）: `node --test` 平均約2,412ms vs Vitest 平均約5,732ms
  - 解釈: fork worker起動とtransform/モジュール読込コストが支配し、小規模ではVitestの方が重い。**Vitest導入による高速化は確認されない**（統一ランナーとしての保守性・並列性・診断性の利点と分けて判断）。
  - 非同期待機プローブのファイル並列（2ファイル）では wall 約4.1秒 vs 直列 約7.0秒で並列効果を確認。
  - Vitest 5では `describe.sequential` APIは存在せず、既定の `describe` が逐次実行（競合DB試験の直列指定はCLI/設定の `fileParallelism: false` または既定逐次 `it` を使う）。
- Playwright Coreは `chromium.launch` によるローカル起動で共存可能（Vitest Browser Modeへは置き換えない）。
- 独立工程の製品サーバー `pnpm --filter @siso-den/server typecheck`（tsc）も合格（exit 0、wall約28.2秒）。
- 製品 `package.json` の scripts 変更や `test:unit` 等の追加は行っていない（コマンド体系はS9の提案として記載）。証跡: `evidence/C2-PoC-10.json`。
