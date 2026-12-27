# AI Context管理システム

## 目的

この仕組みは、思想往来の設計情報を担当タスクごとに選び、Codexの作業開始時とセッション再開時に渡すためのローカル管理機能です。Wikiを正本とし、リポジトリ内のYAMLには文書索引、関係、タスク対応、決定状態を記録します。要約はWiki本文の代わりにならず、必要な原典を読むための短い案内として使います。

## 構成

- `INDEX.yml` はWiki文書ID、タイトル、URL、分類、状態、文書関係を持ちます。
- `decisions.yml` は決定の状態、PoC検証状態、旧決定との関係を記録します。決定済みと実証済みは別の状態です。
- `tasks.yml` はPoCごとの必須文書と条件付き文書、理由を指定します。
- `cache/manifest.yml` は索引作成時の手動確認情報です。
- `summaries/` は作業開始に必要な短い手書き概要です。
- `scripts/context-resolver.ts` はYAML検証、参照整合、関係検証、依存解決、Manifest生成と進捗保存を担当します。
- `scripts/context-cache.ts` はOutline取得、SHA-256照合とローカルキャッシュを扱います。
- `.data/ai-context/` は取得済み原典、実行時Manifest、作業中タスク、進捗を保存します。Git管理対象外です。

## タスク開始から終了まで

1. `pnpm context:validate` で索引、決定、タスク、参照関係を検証します。
2. `pnpm context:task INT-T04` で必要文書、取得理由、関連決定を確認します。
3. `pnpm context:prepare INT-T04` で作業Manifestと現在のタスクを保存します。
4. `pnpm context:sync` でManifest内の必須文書をOutlineから取得します。
5. `pnpm context:status` でManifest、キャッシュの確認状態、直近の進捗を確認して作業します。
6. 作業終了時に進捗JSONを用意し、`pnpm context:save progress.json` で参照文書、決定ID、検証結果、次の作業を記録します。

依存文書は既定で深さ2まで探索し、同じ文書は一度だけ出力します。循環は検出して検証を失敗させます。条件付き文書は一覧に出ますが、既定では同期しません。条件付き文書も使う場合は `pnpm context:prepare INT-T04 --include-conditional` を実行します。

関係種別の取得方針は明示的に分けます。`dependsOn` と `relations.depends_on` だけを深さ制限付きで自動取得します。`references`、`integrates`、`constrains` は関係表示に使い、追加取得はしません。`supersedes` は旧文書や旧決定を優先対象から外すために使います。`validates` はPoC IDへの対応を示し、文書取得には使いません。タスクの必須・条件付き文書一覧が明示された取得対象です。

INT-A〜Fはそれぞれ独立したWiki文書ではなく、INT統合研究内の節です。索引では同じ親URLとWikiで確認した節見出しを指定します。同期とハッシュは親文書単位です。

## Wiki同期と鮮度

リポジトリ直下の `.env` またはシェル環境に読み取り権限を持つ `OUTLINE_API_TOKEN` を設定します。値はログへ出しません。シェル環境の値を優先します。同期先URLは索引に登録されたOutlineの文書URLに限定します。

取得原典は文書ごとにSHA-256とWikiリビジョンを保存します。同一リビジョンかつ同一ハッシュなら変更なしと扱い、新リビジョンや本文変更を検出したときにキャッシュを更新します。ETagが利用できる応答では条件付き要求を使います。

Wikiへの接続や認証に失敗した場合、既存キャッシュは保持しますが最新とは表示しません。`cached_unconfirmed` は最後の取得以降にWikiと照合できていない状態です。SHA-256照合に失敗したキャッシュは `invalid` となり、原典として使えません。

同期ロックには所有プロセスIDを記録します。次の同期処理は所有プロセスが終了していることを確認した場合にだけ残存ロックを回収します。PIDを読めない古いロックは30秒経過後に回収します。所有プロセスが動作中なら最大15秒待って失敗します。

## コマンド

```sh
pnpm context:validate
pnpm context:task INT-T04
pnpm context:prepare INT-T04
pnpm context:sync
pnpm context:status
pnpm context:save progress.json
pnpm context:test
```

## セッション進捗JSON

秘密情報やWiki本文は進捗に含めません。参照と実行結果だけを記録します。

```json
{
  "summary": "T04の停止条件を確認",
  "next": ["実SIGTERMでの停止を検証する"],
  "verification": [
    { "command": "実SIGTERM試験", "result": "not_run", "evidence": "次回実施" }
  ],
  "consultedDocuments": ["INT", "DB-H"],
  "consultedDecisions": ["INT-C"]
}
```

次のセッションでは `pnpm context:status` を実行して担当PoC、取得状態、前回の次アクションを読み、必要なら `pnpm context:sync` で最新原典を確認してから再開します。
