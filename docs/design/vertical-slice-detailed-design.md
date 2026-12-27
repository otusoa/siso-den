# 垂直スライス詳細設計（起案・Wiki承認待ち）

対象: 第1期再設計ロードマップ第3節「史料1件の登録から閲覧まで」（6機能）の最初のスライス（機能1〜3）+ 機能4〜6の骨格。
位置づけ: INT明文「物理DB、権限表、API、状態遷移等は詳細設計として明示承認を得る」への回答案。承認前に製品コード（`apps/*/src/`）へは実装しない。
基礎: `apps/server/poc/db/migrations/0000〜0008` の実績スキーマを選定・最小化したもの。設計原則はINT-A〜F（127件決定）に従う。

## 0. 前提

- スキーマ名: 製品は `siso`（PoCの `siso_poc` とは分離）。Graphile Worker用スキーマ（`graphile_worker`）は既定のまま。
- ORM: Drizzle（条件付き採用の維持。正式採用表記は従来どおり保留）。
- 版モデル: `sources.current_version` + `source_revisions(source_id, version)` 複合主キー（0000・0001実績）。旧版は上書きしない（INT-B）。
- 認証: Better Auth（0004実績テーブルをそのまま昇格）。`auth_user.role` は `member|researcher|owner`、`sources.visibility` は 0006 実績と同一の3値。

## 1. 物理DBスキーマ（`siso`）

### 1.1 史料・版（0000・0001・0006より）

```sql
CREATE TABLE siso.sources (
  id              integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  title           text NOT NULL,                -- 新規: 登録時必須の表示名
  current_version integer NOT NULL DEFAULT 1,
  visibility      siso.source_visibility NOT NULL DEFAULT 'researcher',  -- member|researcher|owner
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE siso.source_revisions (
  source_id  integer NOT NULL REFERENCES siso.sources(id),
  version    integer NOT NULL,
  body       text NOT NULL,          -- 校訂済み本文（機能5で確定版を書く）
  metadata   jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, version)
);
```

- `sources.current_version` と最新版の整合はT03実績の原子更新（同一トランザクションでの版挿入+current_version更新+Job登録）で保証。
- 挿入時 `version = 1` の初期版（空本文可）を同時作成する。

### 1.2 原典ファイル（0003より昇格）

```sql
CREATE TABLE siso.original_files (
  id        uuid PRIMARY KEY,
  source_id integer NOT NULL REFERENCES siso.sources(id),
  version   integer NOT NULL,          -- 新規: どの版に紐づく原典か（版固定）
  filename  text NOT NULL,
  size      bigint NOT NULL,
  sha256    text NOT NULL,
  mime_type text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, version, sha256)  -- 同版への同一内容重複登録拒絶
);
```

- 保存フローはT05実績の「ステージング→サイズ/ハッシュ検証→ファイル確定→DB参照確定」。上書き拒絶・整合検出は `poc/storage/originals.ts` を昇格。

### 1.3 Run / Attempt / Artifact（0007・0008より昇格、名称から `ai_poc_` 接頭辞を除去）

```sql
CREATE TABLE siso.runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          text NOT NULL,          -- 'ocr' | 'translate' | 'terminology'
  source_id     integer NOT NULL REFERENCES siso.sources(id),
  input_version integer NOT NULL,       -- 入力版固定（INT-C）
  status        text NOT NULL DEFAULT 'pending',
  -- status: pending | running | awaiting_review | succeeded | failed | unknown | cancelled
  budget_id     uuid REFERENCES siso.budgets(id),   -- AI種のみ。OCRはNULL
  result        text,                    -- 失敗理由コード等（成果物本体はartifactsへ）
  created_by    text NOT NULL REFERENCES siso.auth_user(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  finalized_at  timestamptz
);

CREATE TABLE siso.attempts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id      uuid NOT NULL REFERENCES siso.runs(id),
  seq         integer NOT NULL,
  provider    text NOT NULL,            -- 'ndlocr-lite' | AIプロバイダID
  outcome     text NOT NULL,            -- 'succeeded' | 'failed' | 'unknown'
  result      text,                     -- 失敗・不明の詳細（機械判読コード）
  usage_units integer NOT NULL DEFAULT 0,
  cost_cents  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, seq)
);

CREATE TABLE siso.artifacts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id        uuid REFERENCES siso.runs(id),      -- 採用確定後も来歴として保持
  source_id     integer NOT NULL REFERENCES siso.sources(id),
  output_version integer NOT NULL,     -- 成果を書き込む版（旧成果非上書き: T09実績）
  seq           integer NOT NULL,       -- 版別通番
  kind          text NOT NULL,          -- 'ocr_raw' | 'ocr_confirmed' | 'translation' | 'terminology'
  body          jsonb NOT NULL,         -- 種別ごとの構造化成果物
  adopted       boolean NOT NULL DEFAULT false,   -- 版別確認と採用を別事象に（AI-G7）
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, output_version, seq)
);
```

- `body` を text→jsonb に変更: OCR座標・訳文・用語解説を種別ごとに構造化保存するため。スキーマ定義は `packages/shared` のZod契約（第3節）と1対1。

### 1.4 予算（0007より昇格）

```sql
CREATE TABLE siso.budgets (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label          text NOT NULL,
  limit_cents    integer NOT NULL,
  reserved_cents integer NOT NULL DEFAULT 0,   -- 原子予約（AI-I）
  used_cents     integer NOT NULL DEFAULT 0
);
```

### 1.5 引用（0001より、必要になった時点で昇格・本スライスでは作成しない）

`citations(id, source_id, version)` は機能3の最小VIEWで版固定参照として使用するため本スライスにも含める:

```sql
CREATE TABLE siso.citations (
  id         integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  source_id  integer NOT NULL,
  version    integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (source_id, version) REFERENCES siso.source_revisions(source_id, version)
);
```

### 1.6 認証（0004をそのまま・スキーマ名のみ変更）

`auth_user / auth_account / auth_session / auth_invite / auth_verification / auth_bootstrap` を `siso` スキーマへ移動。カラム変更なし。`auth_user.role` に `owner` を追加済み（0004実績のrole値に owner を含める）。

### 1.7 採用しないもの（現スライスでは）

- `recovery_runs`（0002）・`auth_poc_run`（0005）: PoC検証用ハーネス。製品ではGraphile Worker自体の実行記録と `runs` で足りる。
- pgvector・PGroonga・RLS・暗号化・世代管理: 後続機能・リリース前区分（ロードマップ第4節どおり）。

## 2. 権限表

ロール: `owner` ≥ `researcher` ≥ `member`。`sources.visibility` は「その史料の閲覧に必要な最低ロール」。

| 操作 | member | researcher | owner | 備考 |
| --- | --- | --- | --- | --- |
| 史料一覧・メタデータ閲覧 | visibility=memberのみ | visibility≤researcher | 全て | 一覧は可視範囲のみ返す |
| 原典ファイル取得（認可付き配信） | 同上 | 同上 | 全て | 配信はT06実績の認可付きストリーム |
| 原文（source_revisions.body）閲覧 | 同上 | 同上 | 全て | 確定版のみ。未採用artifactは出さない |
| 史料登録・原典アップロード | ✗ | ✗ | ○ | 新版作成を含む |
| 版確定（校訂本文の採用） | ✗ | ○ | ○ | 採用は版別確認と別事象 |
| OCR実行要求 | ✗ | ○ | ○ | 実行時再評価（下記） |
| AI翻訳・用語解説実行要求 | ✗ | ○ | ○ | 送信直前再評価+予算原子予約 |
| artifact確認（人間校訂UI） | ✗ | ○ | ○ | 自らのRunに限らない（研究上の確認は横断可） |
| 招待発行・ユーザー管理 | ✗ | ✗ | ○ | 0004実績のinvite |
| 予算設定・変更 | ✗ | ✗ | ○ | AI-I |

Worker実行時再評価（INT-D「Job登録時の権限を永久に信用しない」）:
- 各TaskはJobペイロードの権限を信用せず、`runs.created_by` の主体と `sources.visibility` を実行時にDBから再取得して判定。
- 判定不能・権限喪失時はFail-Closed（Runをfailed、成果物を作らない）。

## 3. API / DTO契約（`packages/shared`・Zod）

原則（INT-E）: DBレコードを直接公開しない。Jobに秘密・史料全文・認可済フラグを入れない（Run IDのみ）。機械判読エラーコード。

### 3.1 史料登録（機能1）`POST /api/sources`

```ts
createSourceRequest  = { title: string(1..200), visibility: enum('member','researcher','owner'), initialMetadata?: JsonObject }
sourceDto            = { id: number, title: string, visibility, currentVersion: number, createdAt, updatedAt }
```

### 3.2 原典保存（機能2）`POST /api/sources/:id/originals`

```ts
// multipart: file + version（既存版への追加分は SHA-256 重複拒絶）
originalFileDto      = { id: uuid, sourceId: number, version: number, filename: string, size: number, sha256: string, mimeType: string }
```

- ステージング→検証→確定のフローはサーバー内部。検証失敗は `error(code: 'hash_mismatch'|'size_limit'|'duplicate')`。

### 3.3 原文閲覧（機能3）

```ts
// GET /api/sources/:id/revisions/:version  → revisionDto（認可付き）
revisionDto          = { sourceId, version, body: string, metadata, createdAt }
// GET /api/sources/:id/originals/:fileId   → 認可付きファイル配信（ストリーム）
listSourcesDto       = { sources: sourceDto[] }   // 可視範囲のみ
```

### 3.4 OCR（機能4）

```ts
// POST /api/sources/:id/runs  { kind: 'ocr', inputVersion: number }
runDto = { id: uuid, kind, sourceId, inputVersion, status, createdBy, createdAt }
// GET /api/runs/:id → runDto + attempts の要約（成果物本体は別）
// GET /api/sources/:id/artifacts?version=&kind= → artifactDto[]（未採用含む・認可付き）
artifactDto          = { id, runId, sourceId, outputVersion, seq, kind, body: JsonObject, adopted, createdAt }
// POST /api/artifacts/:id/adopt  → 版別確認→採用を別事象化（AI-G7）。採用時に版本文を更新する原子トランザクション
```

### 3.5 AI翻訳・用語解説（機能6・モック結線）

`POST /api/sources/:id/runs { kind: 'translate'|'terminology', inputVersion }` — OCR確定版を入力に。送信判定（AI-H）・予算原子予約（AI-I）は共通AI実行入口で実施。外部API許可までモックProvider。

### 3.6 エラー形式（共通）

```ts
apiError = { error: { code: string, message: string } }   // 機密情報を含めない
```

## 4. Worker Task構成（Graphile Worker・INT-C）

| Task名 | 起点トリガ | 後続Job登録 | 備考 |
| --- | --- | --- | --- |
| `ocr:run` | 原典確定時にRun作成と同一トランザクションでadd_job（T03実績） | なし | `lib/ocr.py`（NDLOCR-Lite）を子プロセス実行。QUEUE-09（子プロセス停止）はこの実装時に必須検証 |
| `ai:run` | translate/terminology Run作成時（同上） | なし | 共通AI実行入口を経由。送信直前再評価・予算原子予約を入口内で実施 |
| `index:rebuild` | （後続・検索機能時） | なし | 本スライスでは未実装 |

- Taskペイロードは `{ runId }` のみ（INT-E）。主体・版はRun記録から取得。
- 再試行はWorker委譲。試行ごとに `attempts` へ1行。外部結果不明（outcome=unknown）は無条件再試行禁止（INT-C）— unknownはRunを `unknown` 状態で確定し人間判断待ち。
- Run状態確定（成功/失敗）と成果物採用は別事象。Job終了＝研究成果確定としない。

## 5. 状態遷移

### 5.1 Run

```text
pending → running → succeeded
                  → failed
                  → unknown      （外部結果不明。無条件再試行禁止、人間判断待ち）
running → awaiting_review → succeeded   （機能5: 校訂UIでの確認を挟む場合）
pending/running → cancelled            （実行取消・QUEUE-07は実装時に検証）
```

- 遷移はいずれも単調（後退不可）。`finalized_at` は succeeded/failed/unknown/cancelled に設定。

### 5.2 版（source_revisions / sources.current_version）

- 新版作成: トランザクション内で `version = current_version + 1` の版を挿入し `current_version` を更新（T03実績の原子更新）。
- 旧版・旧成果物は非上書き・非削除。
- artifact採用 → 対象版の `body`/`metadata` を更新（同一版内の本文確定。探用は版別通番と `adopted` で来歴保持）。

### 5.3 artifact

`生成(adopted=false) → 採用(adopted=true)` のみ。取消・再採用は新版で行う（T09実績）。

## 6. 承認依頼項目

1. 本詳細設計（第1〜5節）の承認
2. 併せて、ロードマップ第0節の「製品機能主導」方針のWiki（PoC総合ガイド）への記録と承認（flowchartとの差異の明記）

承認後のタスク1: 機能1・2（史料登録・原典保存の製品API実装）。
