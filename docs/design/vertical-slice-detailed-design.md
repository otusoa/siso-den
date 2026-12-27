# 垂直スライス詳細設計

正本（Outline Wiki）: https://outline-wiki.pitamai.com/doc/1-4ru8R4e221 （2026-12-27起案登録。以下は利用者承認済みの内容）

対象: 第1期再設計ロードマップ第3節「史料1件の登録から閲覧まで」（6機能）の最初のスライス（機能1〜3）+ 機能4〜6の骨格。
位置づけ: INT明文「物理DB、権限表、API、状態遷移等は詳細設計として明示承認を得る」への回答案。利用者の明示承認（2026-12-27）に基づき製品コード（`apps/*/src/`）への実装を進めている。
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
  original_file_id uuid REFERENCES siso.original_files(id),  -- kind='ocr' では必須（入力原典を固定）
  page_from     integer,                -- PDF等のページ範囲（1始まり・両端含む）。単一画像や指定なしはNULL
  page_to       integer,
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
  output_version integer NOT NULL,     -- 成果の基準版（OCRでは input_version と一致。旧成果非上書き: T09実績）
  seq           integer NOT NULL,       -- 版別通番
  kind          text NOT NULL,          -- 'ocr_raw' | 'ocr_confirmed' | 'translation' | 'terminology'
  body          jsonb NOT NULL,         -- 種別ごとの構造化成果物
  adopted       boolean NOT NULL DEFAULT false,   -- 版別確認と採用を別事象に（AI-G7）
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, output_version, seq)
);
```

- `body` を text→jsonb に変更: OCR座標・訳文・用語解説を種別ごとに構造化保存するため。スキーマ定義は `packages/shared` のZod契約（第3節）と1対1。
- OCR成果は2種類を別Artifactとする（OCR-A）: `kind='ocr_raw'` にNDLOCR生出力、`kind='ocr_alto'` にALTO 4.4正本。`body` は共通来歴（エンジン版・モデルSHA-256・`device`・入力原典IDとSHA-256）に加え、ページごとの `pages: [{ page, xml, sha256, ... }]` 配列を持つ（1 Run が複数ページを処理しても1組の `ocr_raw`/`ocr_alto` に収め、`output_version` は `input_version` とする）。`ocr_alto` の各要素にはさらに `width`・`height`（座標基準の画像ピクセル寸法）・`renderScale`（PDFからの描画倍率）・`vertical`・`baseDirection`・`lineCount`・`text` を保持する。ALTOの `kind` を `artifactKind` へ `'ocr_alto'` として追加済み。版別通番 `seq` の採番は同一入力版に対するトランザクションアドバイザリロックで直列化する。
- Run の入力参照: OCR Run は `original_file_id` を必須とし、その原典が `source_id`・`version = input_version` に属することをアプリと同一トランザクション内で検証する。`page_from`/`page_to` はPDFの対象ページを固定する（1以上、`page_from ≤ page_to`）。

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
| OCR実行要求 | ✗ | ○（当該史料を閲覧可能な場合のみ） | ○ | 閲覧権限＋実行時再評価（下記） |
| AI翻訳・用語解説実行要求 | ✗ | ○ | ○ | 送信直前再評価+予算原子予約 |
| artifact確認（人間校訂UI） | ✗ | ○ | ○ | 自らのRunに限らない（研究上の確認は横断可） |
| 招待発行・ユーザー管理 | ✗ | ✗ | ○ | 0004実績のinvite |
| 予算設定・変更 | ✗ | ✗ | ○ | AI-I |

Worker実行時再評価（INT-D「Job登録時の権限を永久に信用しない」）:
- 各TaskはJobペイロードの権限を信用せず、`runs.created_by` の主体と `sources.visibility` を実行時にDBから再取得して判定。判定条件は要求時と同じ「ロールが researcher/owner、かつ `stopped` ではなく、当該 `visibility` を閲覧可能」。
- 開始時は Run を条件付きで `pending → running` に遷移させ、上記を再評価する。
- 成果確定前の再評価は、同一トランザクション内で **Run行を `FOR UPDATE`・主体の `auth_user` 行を `FOR SHARE`** でロックして実施する（T06実績 `completeRun` の再利用）。通れば成果物INSERTと Run の `succeeded` 更新を同一トランザクションでコミットする。
- 判定不能・権限喪失時はFail-Closed（Runを `failed`＝理由コード付き、成果物を作らない）。利用者の取消による `cancelled` とは区別する。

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
// POST /api/sources/:id/runs  手動起点（researcher/owner かつ閲覧可）
// { kind: 'ocr', inputVersion: number, originalFileId: uuid, pageFrom?: number, pageTo?: number }
// originalFileId は inputVersion 版に属する必要がある。ページ範囲を省略した場合はその原典の全ページ。
runDto = { id: uuid, kind, sourceId, inputVersion, originalFileId: uuid|null, pageFrom: number|null, pageTo: number|null, status, createdBy, createdAt }
// GET /api/runs/:id → runDto + attempts の要約（成果物本体は別）
// POST /api/runs/:id/cancel → 取消（Run作成者本人または owner、かつ閲覧可）。下記の取消条件を参照
// GET /api/sources/:id/artifacts?version=&kind= → artifactDto[]（未採用含む・認可付き）
artifactDto          = { id, runId, sourceId, outputVersion, seq, kind, body: JsonObject, adopted, createdAt }
// POST /api/artifacts/:id/adopt  → 版別確認→採用を別事象化（AI-G7）。採用時に新版を作成し current_version を進める原子トランザクション
```

- `pageFrom`/`pageTo` は 1以上かつ `pageFrom ≤ pageTo` とし、原典のページ数（画像なら1ページ）の範囲内にあることをサーバーで検証する。範囲外やページを持たない原典への指定は 400/422 を返し Run を作らない。
- Run 作成と Job 登録は同一トランザクション。Job は `add_job` を直接呼ばず、SECURITY DEFINER 関数 `siso.register_ocr_job(p_run_id uuid)` 経由で `graphile_worker.add_job('ocr:run', jsonb_build_object('runId', p_run_id), job_key => 'ocr:' || p_run_id::text)` を実行する（T03実績: アプリ用DBロールの直接 `add_job` 拒否を維持）。関数の EXECUTE 権限は `siso_app` にのみ付与し（PUBLIC から REVOKE）、`permissions.sql` を更新する。Worker 用 DB ロールには `siso.runs`・`attempts`・`artifacts`・`original_files`・`auth_user`・`source_revisions`・`sources` への必要最小限の SELECT/INSERT/UPDATE 権限を別途付与する。Task ペイロードは `{ runId }` のみ。
- 取消（`POST /api/runs/:id/cancel`）: 条件付き更新 `UPDATE siso.runs SET status='cancelled', finalized_at=now() WHERE id=$1 AND status IN ('pending','running')` を適用する。既に `cancelled` ならそのまま返し、他の終端状態（`succeeded`/`failed`/`unknown`）なら `409` を返す。Worker の実行中 Task は取消を検知するか、成果確定トランザクションの条件（Run が `running`）に弾かれて成果を作らない。
- 成果確定: 正常終了時に限り、`artifacts`（`ocr_raw`・`ocr_alto` 各1件、`adopted=false`）作成と Run の `succeeded` 更新を同一トランザクションで行う。失敗・取消・権限喪失時は Artifact を作成しない。

### 3.5 AI翻訳・用語解説（機能6・モック結線）

`POST /api/sources/:id/runs { kind: 'translate'|'terminology', inputVersion }` — OCR確定版を入力に。送信判定（AI-H）・予算原子予約（AI-I）は共通AI実行入口で実施。外部API許可までモックProvider。

### 3.6 エラー形式（共通）

```ts
apiError = { error: { code: string, message: string } }   // 機密情報を含めない
```

### 3.7 校訂・正式採用・原典プレビュー（機能5・2026-12-27承認）

詳細なDDL・競合表・画面構成は機能5詳細設計（Wiki: https://outline-wiki.pitamai.com/doc/5ocr-3qoWI0NT6H ）を参照する。原則は以下のとおり。

- 種類と来歴: `artifactKind` に `'ocr_revised'`（人間の校訂の全文スナップショット）を追加する（既存の `'ocr_confirmed'` は本機能では使わない）。人間校訂の `artifacts` 行は `run_id = NULL`（人間の編活動をRunに偽装しない）、`origin = 'human'`、`parent_artifact_id`（直前の校訂版または初回は基礎 `ocr_alto`）、`edited_by`（編集者の `auth_user.id`）を持つ。`body` は `{ text, textSha256, textRepresentation: 'utf8-text', baseArtifactId, sourceRunId }`。
- 正規化の禁止: 校訂テキストに対して NFC/NFKC・改行変換・トリムを行わない（AI-G8-P03・OCR-D）。`textSha256` は保存文字列そのもののUTF-8バイト列のSHA-256。
- 系列とOCC: `siso.editorial_series(source_artifact_id PK, source_id, current_artifact_id, updated_at)` が1つの基礎 `ocr_alto` に対する校訂系列を1本だけ持つ。保存は `current_artifact_id` がリクエストの `baseVersionId` と一致する場合のみ新しい `ocr_revised` をINSERTして進め、一致しない場合は409 `REVISION_CONFLICT` で拒否する（自動マージ・後勝ちなし）。保存は「保存する」操作でのみ行い、自動保存は行わない。
- DBの不変性保護: `siso_app` の `artifacts` へのUPDATE権限を `adopted` 列のみに制限する（`permissions.sql` で `REVOKE UPDATE` 後に `GRANT UPDATE (adopted)`）。`ocr_raw`・`ocr_alto`・`ocr_revised` の `body` はSQLレベルでも更新できない。
- 正式採用: `POST /api/artifacts/:id/adopt`（対象は `ocr_revised` のみ。リクエスト `{ expectedSourceVersion }`）。1つのトランザクションで次を行う: 史料行 `FOR UPDATE` と `current_version` の一致確認（違えば409 `VERSION_CONFLICT`）→ 採用者の `auth_user` 行 `FOR SHARE` で権限再評価（不可なら403/404）→ 採用履歴 `siso.artifact_adoptions`（`artifact_id UNIQUE`・`(source_id, version)` 複合FK・`created_by`・`created_at`）へINSERT（UNIQUE違反なら409 `ALREADY_ADOPTED`）→ `source_revisions` に新版 `version+1` をINSERT（`body` は校訂文字列そのまま、`metadata` は `{ adoptedArtifactId, baseArtifactId, sourceRunId, origin: 'human' }` で内部IDを含めない）と `sources.current_version` 更新 → 対象 `ocr_revised` の `adopted = true` 更新。旧版・旧成果の上書きは行わない。
- 権限: 閲覧・一覧・比較は `mayRead`（史料の `visibility` を未採用のOCR・校訂成果にも継承）。校訂保存と正式採用は `canEditRevision`・`canAdoptRevision`（いずれも researcher/owner かつ閲覧可・`!stopped`）を `src/auth/auth.ts` に定義して一元化する。
- API:
  - `GET /api/sources/:id/artifacts`（既存拡張: `origin`・`baseArtifactId`・`isOwn`・`headArtifactId`・入力原典ID・ページ範囲等の要約を追加）
  - `GET /api/artifacts/:id`（詳細と校訂版の履歴一覧。履歴要素には本文を含めず `id`・`parentArtifactId`・`origin`・`createdAt`・`adopted`・`isOwn` のみ）
  - `POST /api/artifacts/:id/revisions`（校訂保存。`{ text, baseVersionId }` → 201。`:id` は基礎 `ocr_alto` のID）
  - `POST /api/artifacts/:id/adopt`（正式採用。`{ expectedSourceVersion }` → `{ revision, adoption }`）
  - `GET /api/sources/:id/originals/:fileId/preview?page=<N>`（原典プレビュー。PDFは対象ページを `render-pdf` でPNG描画して返し一時ディレクトリは即削除、画像はpng/jpeg/webpのみ配信。配信前にサイズ・SHA-256を照合し不一致は503。`Cache-Control: private, no-store`・`X-Content-Type-Options: nosniff`）
- DTOと識別情報: `source_revisions.metadata` にも新規DTOにも編者・採用者の内部ID・ユーザー名を入れない。公開DTOでは `origin`・`createdAt`・`adopted`・`isOwn`（自分の編集かの真偽値）を返す（AUTH-F）。編者・採用者のIDの記録はDBの `edited_by`・`artifact_adoptions.created_by` に行う。
- UI: 既存 `/sources` から入る独立画面 `/ocr-review?id=<sourceId>`（サイドバー項目は増やさない）。左ペインの切替（基礎OCR・原典画像・生XML/ALTO）＋右ペインの編集欄、比較表示、採用の確認パネル。トーストは使わず状態を操作箇所の文字で示し、ライトモードの生成り・茶色の既存トークンを使う。差分ライブラリは導入せず並列表示中心とする。

## 4. Worker Task構成（Graphile Worker・INT-C）

| Task名 | 起点トリガ | 後続Job登録 | 備考 |
| --- | --- | --- | --- |
| `ocr:run` | 研究者・オーナーによる `POST /api/sources/:id/runs` の手動要求（原典確定時の自動登録は行わない）。Run作成と同一トランザクションで `siso.register_ocr_job` 経由 add_job | なし | NDLOCR-Lite（`lib/ocr_worker.py` 系）を子プロセス実行。QUEUE-09（子プロセス停止）はこの実装時に必須検証 |
| `ai:run` | translate/terminology Run作成時（同上） | なし | 共通AI実行入口を経由。送信直前再評価・予算原子予約を入口内で実施 |
| `index:rebuild` | （後続・検索機能時） | なし | 本スライスでは未実装 |

- Taskペイロードは `{ runId }` のみ（INT-E）。主体・版・入力原典はRun記録から取得。
- 再試行はWorker委譲。試行ごとに `attempts` へ1行。外部結果不明（outcome=unknown）は無条件再試行禁止（INT-C）— unknownはRunを `unknown` 状態で確定し人間判断待ち。OCRでは「プロセス終了後に生出力・ALTOの完全性を検証できない場合」を unknown とし、入力不備・権限喪失などの永続的エラーは failed で再試行しない。
- **Worker停止（SIGTERM等による `abortSignal` 中断）と利用者の取消を区別する**。Worker停止由来の中断では Run を `cancelled` にせず `cancelled` 更新も成果確定も行わず、Graphile Worker のジョブ残存・再試行に委譲する（INT-T04のgraceful shutdown実績と整合）。`cancelled` にするのは利用者の取消要求だけとする。
- Run状態確定（成功/失敗）と成果物採用は別事象。Job終了＝研究成果確定としない。

## 5. 状態遷移

### 5.1 Run

```text
pending → running → succeeded
                  → failed
                  → unknown      （外部結果不明。無条件再試行禁止、人間判断待ち）
running → awaiting_review → succeeded   （機能5: 校訂UIでの確認を挟む場合）
pending/running → cancelled            （利用者の取消要求のみ・QUEUE-07は実装時に検証）
```

- 遷移はいずれも単調（後退不可）。`finalized_at` は succeeded/failed/unknown/cancelled に設定。
- Worker停止等の協調的中断は `cancelled` 遷移の対象外とする。

### 5.2 版（source_revisions / sources.current_version）

- 新版作成: トランザクション内で `version = current_version + 1` の版を挿入し `current_version` を更新（T03実績の原子更新）。
- 旧版・旧成果物は非上書き・非削除（INT-B、AI-G6/G7）。
- artifact採用 → 採用する確定本文（校訂版 `ocr_revised` の全文）を本文とする **新版（`version = current_version + 1`）を挿入して `current_version` を更新**し、採用履歴（`artifact_adoptions`）の挿入と対象 `ocr_revised` の `adopted = true` 更新を行う（すべて同一トランザクション）。既存版の `source_revisions.body` は上書きしない。採用しても旧版への確認状態は自動継承しない（AI-G7）。

### 5.3 artifact

`生成(adopted=false) → 採用(adopted=true)` のみ。取消・再採用は新版で行う（T09実績）。

## 6. 承認の状況と残項目

1. 本詳細設計（第1〜5節）は利用者がチャットで明示承認済みで、2026-12-27に Outline Wiki（https://outline-wiki.pitamai.com/doc/1-4ru8R4e221 ）へ起案登録済み。今後の正本はWiki側とし、改訂時はWikiを優先して更新する。
2. 機能4（OCR）の起点・入力と成果契約・認可／原子性／取消については、2026-12-27の設計照合で以下を利用者が承認した: 手動起点のみ（§4自動登録なし）／入力は `originalFileId`＋ページ範囲／成果は `ocr_raw` と `ocr_alto` の別Artifact・`body` にXMLと来歴／採用時は新版作成／実行要求は閲覧権限＋researcher/owner・再評価は既存のT06方式を再利用／`siso.register_ocr_job` 経由の原子登録／`POST /api/runs/:id/cancel` による取消。
3. ロードマップ第0節の「製品機能主導」方針のWiki（PoC総合ガイド）への記録は別途対応とする。
4. 機能5（OCR成果物の確認・校訂・正式採用）の設計は2026-12-27に利用者が承認（§3.7・§5.2を参照）。

承認後の実施状況: 機能1・2の製品APIと機能4の製品OCR API・Worker接続は実装・ローカル検証済み。機能5を実装・検証する。
