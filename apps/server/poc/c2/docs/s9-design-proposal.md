# Phase C2 統合PoC S9：最小DB/API設計案（提案・未適用）

本書は隔離PoC（S0〜S8合格・C2-PoC-10合格）の結果に基づく**設計提案**である。本書のSQL・権限・APIパスは確定仕様ではなく、作成・DB適用・製品コード変更・commit/pushは行っていない。実Provider送信の解禁も別途明示承認があるまで行わない。

## 1. 既存DBだけで満たせた要件／満たせなかった要件

### 1.1 既存DB・既存資産で満たせたもの（PoC実測）

- **Run / Job**: `siso.runs`（`kind` text・`budget_id`・`input_version`・`original_file_id`・`created_by`・`status`）をそのまま利用できた。`result` には逆参照バックポインタだけを置き、Preview正本とは切り離せた。
- **Attemptの中心利用**: `siso.attempts` は既存の9物理列（追加列ゼロ）のまま、通信状態を `outcome`（text・CHECK制約なし）に、非秘密の来歴JSON（digest・版ID・httpStatus・providerRequestId・理由コード）を `result` に格納して動作した。公開API側は既存の `api/evaluations/runs/[id].get.ts` や `api/runs/[id].get.ts` が `result` を返さない設計のため、内部メタデータを公開DTOから守れることを確認した。
- **Graphile Worker同一Tx登録**: `SECURITY DEFINER` のジョブ登録関数経由の `graphile_worker.add_job` が、Confirmトランザクションに**参加**し、後段のConsent消費UPDATE失敗でRun・ジョブ・予約ごとROLLBACKされることを実測した（Graphile 0.18では公開 `jobs` ビューに `payload` はなく、実体は `_private_jobs`・公開列は `key`）。
- **認証・ロール・史料可視性**: 製品 `createAuth`（Better Auth 1.7.30）でsignUp/signIn/getSessionを専用DBに対して実施。`cookieCache` 無効のため `role`/`stopped` のDB変更が次の `getSession` に即座に反映され、停止ユーザーへの新規セッション発行も `databaseHooks` で拒否された。`mayRead`/`canRequestOcr`/`isOwner` と `FOR SHARE` 行ロックをAPI・Confirm・Workerで再利用できた。
- **Artifact・原典の不変性と人間成果との分離**: `c2_app` に `artifacts` 本文UPDATE権限がない製品権限のおかげで、入力OCR raw/ALTO・原典はPoCの前後でhash・本文とも不変だった。AI成果を `kind='ocr_evaluation'` の新規Artifactとして追記できた。
- **既存Adapterの `buildRequestBody`**: `createOpenAICompatibleAdapter` のリクエスト組立を再利用して実HTTP bodyとSHA-256を固定できた。`guarded-http.ts` の `extractRequestId`・`redactSecret` も再利用できた。

### 1.2 既存構造だけでは満たせず、追加構造が必要だったもの（具体的な失敗証拠）

| 責務 | 既存構造だけの失敗・限界（PoCでの実証） | 追加が必要な最小構造 |
|---|---|---|
| 不変PreviewとConsent単回消費 | `runs.result` は可変で `endRun` が失敗時に上書き、`?preview=true` はstateless。`siso.runs` からPreview前の同意スナップショットを作れない | `evaluation_previews` 1表（不変本体＋消費列統合のB案）＋不変性DBトリガー／`SECURITY DEFINER` 消費関数 |
| 複数親の権利継承・派生由来 | `artifacts.parent_artifact_id` は1列のみで、第2親の辞書Artifact IDを辿れず、単一親追跡だと辞書のprohibitを見落とすことを実DB行で確認 | 既存由来（`run_id`・`original_file_id`・`parent_artifact_id`）と重複しない「追加の入力Artifact由来」のみを表す関係表（下記でFK付きの形を提案） |
| Rights Revision（版管理） | 権利情報をArtifact本文へ混在させない要件と、独立した版・根拠・確認期限の保持を既存テーブルで満たせない | `rights_rule_revisions` 不変表（`source_id` を基本FK、`artifact_id` は任意の絞り込み対象としてFK） |
| Provider Profile Revision | `ProviderSettings` はenv由来で可変、`kind` はモデル系列ラベルでGatewayと最終Providerの契約条件を持たない | `provider_profile_revisions` 不変表（不変JSONB＋`content_sha256`＋`profile_key`+`revision_no` UNIQUE） |
| 予算の予約/返却/精算/unknown/後日調整 | QA-08既存 `budget-ledger.ts` を専用DBで再現したところ：①`ensureRow` が `limit_cents` を50→500へ上書き ②`settleInTx` 2回実行で `used_cents` が20→40へ二重加算（`reserved` はgreatestで0に戻る）③`runWithReservation` の例外catchが `chargedCents:0` で予約を全額返却（送信後に例外が出ると0円扱いになるリスク） | 予約行テーブル（Run単位UNIQUE・費用状態）＋追記のみの台帳履歴（一意 `idempotency_key`）。残高の正本を既存 `budgets` に統合するなら `uncertain_cents` 1列追加で二重書きをなくす |
| Run作成前の拒否追跡 | `attempts.run_id` はNOT NULLなので、Preview拒否やConfirm拒否のための偽Runを作らない限りAttempt行を持てない | 最小の `transfer_decisions` 表（`run_id` 等はNULL可・理由コード・policyVersion・context hash・時刻のみ。Event Storeではない） |
| Attemptの状態履歴の非上書き・並行実行の曖昧性 | `attempts` は現状値の1行であり、複数回の遷移（例：`response_received/reserved` → `response_received/settled`）や二重コールバックの順序証跡を残せない。また並行5 Worker試験で「実行中の `dispatch_started` を別Workerが中断と誤認し `unknown` 化する（HTTPは1だが成果確定0）」ことが起きた | `attempt_transfer_events` 追記表＋ジョブlease/fencingまたは回収猶予時間の仕様 |

なお、`runs.kind`/`artifacts.kind` はDBではtext（CHECKなし）なので追加テーブル変更なしで動いたが、TS定数 `runKind`/`artifactKind` と共有 `artifactKindSchema` に `ocr_evaluate` 等が入っていない不整合は既存のまま残っている（ユーザー確認事項）。

## 2. 最小物理スキーマ案（未適用・DDL提案）

既存16テーブルへの非破壊的変更を最小化するため、**基本は新規表の追加のみ**。残高カウンタの二重管理（PoCでは `siso.budgets` と `c2_poc.budget_accounts` を両方更新していた）を避けるため、予算残高の正本は既存 `siso.budgets` に寄せる案（`uncertain_cents` 列1つだけ追加・既存行はDEFAULT 0）とする。新規テーブルは次の **6表＋予約/台帳の2表＝合計8表** をフル提案とし、内訳の一部統合も可能（下記注）。

1. `siso.rights_rule_revisions`（不変）
2. `siso.artifact_input_relations`（追加の多対多由来のみ。既存の `parent_artifact_id` や `runs.original_file_id` で表せる関係は重複保存しない）
3. `siso.provider_profile_revisions`（不変）
4. `siso.evaluation_previews`（不変本体＋Consent消費状態）
5. `siso.transfer_decisions`（Run前拒否・各段階拒否の追記記録）
6. `siso.attempt_transfer_events`（通信5状態×費用4状態の追記履歴）
7. `siso.budget_reservations`（予約・費用状態の現在値・CAS対象）
8. `siso.budget_ledger_entries`（予約・解放・精算・調整の追記のみ履歴・`idempotency_key` UNIQUE）
＋既存 `siso.budgets` へ `uncertain_cents integer NOT NULL DEFAULT 0` を1列追加（残高の単一正本化のため。二重書きを避けられない場合は、PoCと同じ `budget_accounts` 投影表に切り替えて `budgets` のカラム変更をゼロにする代替も可）。

### DDL案（参考。`siso` スキーマ内の新規表）

```sql
-- 権利ルール版：史料を基本FK、Artifact固有の絞り込みは任意（FK付き）
CREATE TABLE siso.rights_rule_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id integer NOT NULL REFERENCES siso.sources(id) ON DELETE RESTRICT,
  artifact_id uuid REFERENCES siso.artifacts(id) ON DELETE RESTRICT,
  revision_no integer NOT NULL,
  rules jsonb NOT NULL,
  evidence jsonb NOT NULL, -- 根拠種別・URI・確認者・確認日時・reviewDueAt・evidenceArtifactId（バイナリ重複なし）
  content_sha256 text NOT NULL,
  created_by text NOT NULL REFERENCES siso.auth_user(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rights_rule_revisions_uniq UNIQUE (source_id, artifact_id, revision_no)
);

-- 追加の多対多「入力Artifact由来」（第2親の辞書等をFK付きで表現）
CREATE TABLE siso.artifact_input_relations (
  child_artifact_id uuid NOT NULL REFERENCES siso.artifacts(id) ON DELETE RESTRICT,
  parent_artifact_id uuid NOT NULL REFERENCES siso.artifacts(id) ON DELETE RESTRICT,
  relation text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT artifact_input_relations_pk PRIMARY KEY (child_artifact_id, parent_artifact_id, relation),
  CONSTRAINT artifact_input_no_self CHECK (child_artifact_id <> parent_artifact_id)
);
-- 索引: (parent_artifact_id) を逆引き用に追加

CREATE TABLE siso.provider_profile_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_key text NOT NULL,
  revision_no integer NOT NULL,
  body jsonb NOT NULL, -- Gateway＋finalProvider・retention・training・ZDR・region・根拠・secretRef（名のみ）
  content_sha256 text NOT NULL,
  created_by text NOT NULL REFERENCES siso.auth_user(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT provider_profile_revisions_uniq UNIQUE (profile_key, revision_no)
);

CREATE TABLE siso.evaluation_previews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requested_by text NOT NULL REFERENCES siso.auth_user(id), -- 所有者束縛（他者のPreview横取り防止）
  preview_digest text NOT NULL UNIQUE,
  payload_digest text NOT NULL,
  immutable jsonb NOT NULL, -- previewDigestの正準JSON入力（requestedBy・版・digest・価格・Profile・H4 DTO等）
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  consented_at timestamptz, consented_by text,
  consumed_at timestamptz, consumed_by text,
  consumed_run_id uuid REFERENCES siso.runs(id) ON DELETE RESTRICT,
  idempotency_key text UNIQUE
);
CREATE UNIQUE INDEX evaluation_previews_consumed_run_uniq
  ON siso.evaluation_previews (consumed_run_id) WHERE consumed_run_id IS NOT NULL;

CREATE TABLE siso.transfer_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  preview_id uuid REFERENCES siso.evaluation_previews(id) ON DELETE RESTRICT,
  run_id uuid REFERENCES siso.runs(id) ON DELETE RESTRICT,
  attempt_id uuid REFERENCES siso.attempts(id) ON DELETE RESTRICT,
  stage text NOT NULL, allowed boolean NOT NULL,
  reason_codes jsonb NOT NULL, policy_version text NOT NULL,
  context_sha256 text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE siso.attempt_transfer_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL REFERENCES siso.attempts(id) ON DELETE RESTRICT,
  event_seq integer NOT NULL,
  comm_state text NOT NULL CHECK (comm_state IN ('denied','failed_before_dispatch','dispatch_started','response_received','unknown')),
  cost_state text NOT NULL CHECK (cost_state IN ('reserved','uncertain','settled','released')),
  meta jsonb NOT NULL DEFAULT '{}'::jsonb, -- 秘密・本文・Bearerを含めない制約はアプリとトリガー/レビューで担保
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT attempt_transfer_events_uniq UNIQUE (attempt_id, event_seq)
);

CREATE TABLE siso.budget_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL UNIQUE REFERENCES siso.runs(id) ON DELETE RESTRICT,
  attempt_id uuid REFERENCES siso.attempts(id) ON DELETE RESTRICT,
  budget_id uuid NOT NULL REFERENCES siso.budgets(id) ON DELETE RESTRICT,
  reserved_cents integer NOT NULL, charged_cents integer,
  state text NOT NULL CHECK (state IN ('reserved','released','settled','uncertain')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE siso.budget_ledger_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL UNIQUE,
  reservation_id uuid REFERENCES siso.budget_reservations(id) ON DELETE RESTRICT,
  budget_id uuid REFERENCES siso.budgets(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('reserve','release','settle','uncertain','adjust')),
  reserved_delta integer NOT NULL DEFAULT 0, spent_delta integer NOT NULL DEFAULT 0, uncertain_delta integer NOT NULL DEFAULT 0,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE siso.budgets ADD COLUMN uncertain_cents integer NOT NULL DEFAULT 0;
```

上記DDLの `rights_rule_revisions` の一意制約はPostgreSQLでNULLを含む一意制約の扱い（`NULLS NOT DISTINCT` の指定がないと `artifact_id IS NULL` の同版が重複し得る）に注意が必要なため、実装時は `UNIQUE NULLS NOT DISTINCT (source_id, artifact_id, revision_no)`（PostgreSQL 17対応）または部分一意索引2本を使うこと（PoCでは `subject_key` をNOT NULLにして回避していた点の改善）。

### 論理ER図（既存表との関係）

```mermaid
flowchart LR
  S[sources] --> PV[evaluation_previews]
  R[runs] --> PV
  R --> AT[attempts 既存9列のまま]
  R --> BR[budget_reservations]
  B[budgets] --> BR
  BR --> BL[budget_ledger_entries 追記のみ]
  AT --> AE[attempt_transfer_events 追記のみ]
  R --> D[transfer_decisions]
  PV --> D
  PV -.参照する版ID群.-> RR[rights_rule_revisions 不変]
  PV -.参照する版ID.-> PP[provider_profile_revisions 不変]
  S --> RR
  AR[artifacts] --> AIR[artifact_input_relations 多対多]
  AR --> RR
  AR --> TE[既存 artifacts 出力・human review分離]
  R --> AR
```

## 3. Preview不変性とConsent単回消費のDB権限・トランザクション設計

### 3.1 権限（PoCの列GRANTからさらに強化する点）

PoCでは検証のため `c2_app` に消費6列の直接UPDATE権限を与えたが、これはSQLインジェクション発生時にアプリロールが自分で `consumed_at` を書き換える余地を残す。**製品では `evaluation_previews` への直接UPDATE・DELETE権限を完全に外し、`SECURITY DEFINER` の `consume_preview(...)` 関数のEXECUTEだけを許可する**ことを推奨する（関数は独自COMMITせず呼び出し元のトランザクション内で動作する）。

```sql
-- 概念案（未適用）
REVOKE ALL ON siso.evaluation_previews FROM siso_app;
GRANT SELECT, INSERT ON siso.evaluation_previews TO siso_app;
REVOKE UPDATE, DELETE ON siso.evaluation_previews FROM siso_app;

-- 関数内部の要点：
-- UPDATE siso.evaluation_previews
--   SET consented_at=now(), consented_by=$actor, consumed_at=now(), consumed_by=$actor, consumed_run_id=$runId, idempotency_key=$idem
--   WHERE id=$id AND requested_by=$actor AND preview_digest=$digest AND consumed_at IS NULL AND expires_at > now()
--   RETURNING id
-- search_path = pg_catalog, pg_temp を固定し、EXECUTE は PUBLIC からREVOKEして siso_app のみへGRANT
```

さらにPoCで効果を確認したBEFORE UPDATE不変トリガー（`immutable`・`preview_digest`・`payload_digest`・`expires_at` の変更拒否、`consumed_at` 設定後の一切の更新拒否）を残し、管理者ロールの誤操作に対する多層防御とする。`INSERT` はPreview発行時のみで、その後の更新はconsume関数だけに閉じる。

### 3.2 Confirmのトランザクション順序（C2-PoC-07）

1. APIは routeの `sourceId`・セッション主体を確定し、クライアント入力をstrictスキーマで検査（`previewDigest`, `consentAccepted: true`, 任意でヘッダー `Idempotency-Key` のみ）。
2. 同一Txを開始：
   - 予算アカウント単位の `pg_advisory_xact_lock` を先に取得（ロック順の統一。PoCではPreview行ロックを先に取ったためデッドロック未発生だったが、別Preview間の競合を考慮して「budget lock → Preview行ロック」の順に固定する。デッドロックの組合せ網羅は未検証）
   - Preview行を `FOR UPDATE` で読み、`requested_by`・`preview_digest`・未消費・期限を検査。冪等キーが既に同一Previewで消費済みならRun確定処理をせず既存Runを返す。
   - `auth_user`・`sources` を `FOR SHARE` で読み、`mayRead`・`canRequestOcr`（最新の `role`・`stopped`・`visibility`）を再評価。
   - DBから固定入力・OCR raw/ALTOハッシュ・H4 DTO・実HTTP bodyの `requestBodySha256` を再構成してPreview値と照合（`canonicalDigest` 再計算を含む）。
   - 最新のRights Revision ID集合・Provider Profile Revision ID・有効なProfile条件・Price Master版・PDPを再評価し、Preview時と同一かつ適格であることを確認。
   - 条件付きUPDATEで予算を予約（`limit_cents` をenv値で上書きしない、既存枠上限の引き上げは管理関数のみ）し、予約行を `run_id` 一意で作成（費用状態 `reserved`）。
   - `siso.runs` を `pending` でINSERTし、PreviewのIDを逆参照としてのみ記録。`SECURITY DEFINER` のジョブ登録関数（Task識別子はC1の `ocr:evaluate` と分けて `c2:transfer` 等・`job_key` にPreview IDを使用）を同じTxで呼ぶ。
   - `consume_preview` 関数で消費を確定（1行更新できなければ例外を投げてTx全体をROLLBACK）。
   - 許可Decisionを `transfer_decisions` に追記してCOMMIT。
3. いずれかの段階で拒否ならROLLBACK後、別の短いトランザクションで拒否Decisionだけを `run_id = NULL` で追記する（同一Tx内でINSERTしてROLLBACKすると拒否記録まで消えるため）。
4. HTTP応答喪失時はPOSTを自動再送せず、クライアントは `GET /api/evaluation-previews/:id` で `consumedRunId` を照合する。基本の二重Confirmは409 `ALREADY_CONSUMED`。

## 4. Rights / Provider Profile Revisionの保持・更新・監査

- いずれも**追記専用の不変版**。`UPDATE`・`DELETE` はアプリロールに付与せず、訂正・条件変更・失効は次の `revision_no` の新規INSERTとする。行は `ON DELETE RESTRICT` で参照保護し、物理削除しない（保持期間・保管廃棄は別途法務/契約判断）。
- 権利の対象はC2-01どおり史料 `source_id` を基本FKとし、特定Artifactのみの追加制限にだけ任意 `artifact_id` を使う。過去Run・Previewは「当時参照したRevisionのUUIDと `content_sha256`」を `immutable` / `attempts.result` / Artifactの来歴メタデータに保存するので、後からv2が禁止でも過去の参照関係は不変（ただし過去の許諾を使った新規送信は最新版の再評価で止める）。
- `content_sha256` は `siso-canon-v1` の `canonicalDigest` を使い、jsonb `::text` をハッシュしない（PostgreSQL jsonbのキー順整形を跨いで同一digestになることをS3で実測）。
- 権利ルールの評価はS2で修正した不変条件を必須とする：適用対象のルール0件は `unknown`（deny）、permitの `providerIds` は親子で**積集合**、prohibitの `providerIds` は禁止適用範囲としてのみ絞る、ダイヤモンド合流は非循環（経路別訪問集合またはPGの再帰CTE `CYCLE` 構文を利用しつつ重複到達を区別）、循環・欠損親はdeny。Evidenceの `evidence_artifact_id` は実在のArtifactへ参照整合させ、EvidenceのURI・本文・バイナリ・`evidenceArtifactId` はH4 DTOへ含めない。
- Provider ProfileはGatewayと最終Providerを別主体として保存し、ZDRは「対応」と「有効化」を分ける。`secretRef` は環境変数名等の参照文字列のみで、APIキー値は保存しない。Approval（ベンチマーク承認の構成版）はPhase Cの構成承認・C3の責務と接続するため、C2の初期テーブルではProfile Revisionの有効期限・根拠確認と混同しない（ApprovalをProfileに内包するか独立表にするかは未決定事項）。
- 登録・変更・停止解除はアプリ層で最新のDB `role='owner'`・`stopped=false`（`isOwner`）を確認する。より強く行うなら、新規RevisionのINSERT自体を `SECURITY DEFINER` の管理関数（内部でowner確認）に限定し、`c2_app` へ直接INSERT権限を与えない（推奨・関数化の要否は判断事項）。

## 5. Attempt通信状態・費用状態の写像と冪等調整

### 5.1 2軸の分離と既存カラム写像

C2-PoC-08に従い、通信状態と費用状態を1つのenumへ混ぜない。`siso.attempts` の物理列は既存9列のまま利用できる（PoCで確認）。`attempts.outcome`（既存値 `send_pending` 等をrenameしない）とC2論理状態の対応は次のとおり：

| 局面 | `siso.attempts.outcome`（保存文字列） | 論理通信状態（`attempt_transfer_events.comm_state`） | 費用状態（`cost_state` / 予約状態） | 外部HTTP |
|---|---|---|---|---|
| 送信前記録のcommit直後（一時の内部段階） | `send_pending`（既存語を利用） | まだイベントは書かず、次の遷移イベントで表現 | `reserved` | 0 |
| 判定・再認可拒否 | `denied`（または既存 `send_denied` を公開写像で `denied` に写像） | `denied` | `released` | 0 |
| socket前に未送信が確定（`send_pending` のみで停止・事前abort） | `failed_before_dispatch` | `failed_before_dispatch` | `released`（全額返却） | 0（発生なし確定） |
| `dispatch_started` commit後・結果未確定 | `dispatch_started` | `dispatch_started` | `reserved` | 開始直後/送信中 |
| HTTP応答受信（200・4xx等） | `response_received` | `response_received` | `settled`（Usage確定）または `uncertain`（Usage不明・成果未確定と両立可能） | 1 |
| 到達・課金不明（timeout/reset/crash/送信中abort） | `unknown`（または既存の `lost` を勝手に使い回さずC2では `unknown`） | `unknown` | `uncertain`（予約額を保守確保・0円にしない） | 届いた可能性あり |

公開APIのDTOへは論理通信状態と安全な理由コード・費用区分だけを出し、既存の `send_pending` / `send_denied` を露出させたくない場合はDTO写像層（既存 `outcomes` 写像と同様）を挟む。`attempts.result` には `requestBodySha256`・`payloadDigest`・`previewId`・`providerProfileRevisionId`・`rightsRevisionIds`・`policyVersion`・`httpStatus`・`providerRequestId`・`reasonCodes` のみをJSONマージし、画像Base64・OCR本文・モデル生本文・Bearerを入れない。

### 5.2 送信前永続化の順序とWorker回収・冪等調整

- Guarded Fetch内の順序はPoCで実証したとおり固定する：①bodyバイト列を1度Buffer化してhash → ②URL/HTTPS/method/headers/model/Gateway/final/Profile content hash/PDP最終判定 → ③SSRF/DNS解決と全IP検査＋接続 `lookup` のピン固定 → ④Attemptの `send_pending` 事前記録と予約の紐付けをCOMMIT → ⑤`runs` ロック下で取消・期限・AUTH再確認し、CAS `WHERE outcome='send_pending'` で `dispatch_started` へ更新してCOMMIT → ⑥この時点以降でのみsocketを開く。④のcommit失敗ではHTTP 0・予約全額返却、⑤失敗・競合負けでもHTTP 0となる（S5/S6実測）。
- 外部HTTP中はDBトランザクション・行ロックを保持しない（S7で `pg_stat_activity` における `idle in transaction` 0件を確認）。長期間開いたセッションで接続プールを占有しないよう接続のタイムアウト・サイズを管理する。
- Worker/再試行の回収ルール（C2-PoC-08・S6実測）：
  - Attemptが `send_pending`（④まで）→ `failed_before_dispatch` へ確定し、予約を全額 `released` へ（予約額は解放）。
  - Attemptが `dispatch_started`（⑤以降）→ `unknown` へCAS遷移し、費用を `uncertain` へ移す（0円にしない・自動再送・自動Provider切替なし）。
  - Attemptが `response_received` で費用 `reserved` のまま停止 → 応答本文は永続保存していないため再送せず、通信状態 `response_received`・費用 `uncertain` のまま保守処理しRunを失敗終端にする。
  - `unknown` 後は同じAttemptの照合のみを行う。OpenCodeの同期推論はProvider側のGET照会ができない（QA-08実測）ため、`reconcile` で未確認のまま `'lost'` と返る場合も「未送信の証明ではない」と扱い、予約を全額返却せず保守精算を維持する。後日の課金確定は人間/請求情報による確認を調整レコードとして追記する。
- 冪等精算の3重ガード（S6実測）：
  1. 予約行の `SELECT ... FOR UPDATE` ＋状態CAS（`reserved` からの各遷移を勝者1回に限定、`reserved -> uncertain -> settled` または `released` の合法遷移のみ許可）。このCASを勝った1回だけが成果ArtifactのINSERTとRun成功確定を行う（二重成果防止）。
  2. `budget_ledger_entries.idempotency_key` の `UNIQUE` 制約（`reserve:<runId>`、`release:<reservationId>`、`settle:<reservationId>`、`uncertain:<reservationId>`、`adjust:<adjustmentId>`）。
  3. 後日調整は元の台帳行を一切UPDATEせず、`kind='adjust'` の新規行に `spent_delta`・`uncertain_delta` と調整理由・前回暫定金額・確定金額を記録する。`uncertain` から直接実費へ確定する場合は `uncertain -= P, spent += A`、暫定settled済みの修正では `spent += (A - prev)` と動かす。`ON CONFLICT DO NOTHING RETURNING` で既存キーなら残高更新をスキップする順序で二重適用を防ぐ（同一行ロック内で計算してINSERTとUPDATEを同一Txで行う）。
  - `attempt_transfer_events` にも `UNIQUE(attempt_id, event_seq)` を設け、状態イベントを追記のみで残す。

## 6. APIの最小追加・変更案（C1 `preview=true` 契約を壊さない）

### 6.1 変更しない既存契約

- `POST /api/sources/:id/evaluation-runs?preview=true`：C1の開始前領域確認（stateless）としてそのまま維持。C2の不変Previewの保存には使い回さない（責務が違うため）。
- `POST /api/sources/:id/evaluation-runs`（非preview）：C1製品Worker向けのローカルmock評価開始契約として残す。C2の外部送信経路とは接続しない。
- C1製品Worker（`ocr:evaluate` と `createLocalEvaluationMock()` 固定）：C2実装・C2 PoC経路から変更しない。
- `GET /api/evaluations/runs/:id`、`GET /api/runs/:id`：既存どおり `attempt.result` を返さない設計を維持。

### 6.2 追加API候補（責務名・パスは提案。未実装・実Nitro経由未検証）

| 責務 | メソッド・候補パス | 入力（strict Zod） | 返却・拒否 |
|---|---|---|---|
| C2 Preview発行 | `POST /api/sources/:id/evaluation-previews` | routeの `:id` を `sourceId` として使用。bodyは `inputVersion`, `ocrRunId`, `altoArtifactId?`, 承認済みの `profileKey`（またはサーバー定義の候補キー）, `purpose:'ocr_evaluate'`, `targets`（lineIdまたはrectのみ、1〜50件）, 表示用オプション。本文・`text`・`imageBase64`・digest・price・budgetIdの指定は**全て400で拒否** | 201: `{ previewId, previewDigest, expiresAt, display }`。`display` は領域text・rect・送信先Gateway/final両名・model・purpose・見積・権利期限などのみで、Base64・Evidence・内部Decision詳細を含めない。PDP/Profile/Rights拒否時はPreviewを作らず `transfer_decisions` を記録し安全な理由コードで403/400 |
| Preview取得（応答喪失照合） | `GET /api/evaluation-previews/:id` | IDのみ。セッション認証＋`requested_by` 本人・史料閲覧権限をサーバーで確認（他人のPreviewは存在秘匿の404方針を既存史料APIと揃える） | `{ previewId, previewDigest, expiresAt, consumed, consumedRunId, display }` |
| Consent・実行確定 | `POST /api/evaluation-previews/:id/confirm` | bodyは `{ previewDigest, consentAccepted: true }` のstrictのみ。任意で `Idempotency-Key` ヘッダー。Provider/model/purpose/targets/価格をbodyで受け付けない | 201 `{ runId }`／409 `ALREADY_CONSUMED`／410 `PREVIEW_EXPIRED`（410を統一するか409系に寄せるかはエラー規約次第）／403 権限失効／409 `INPUT_OR_VERSION_CHANGED`（クライアントには安全な定型メッセージのみ）。POST自動再送なし |
| Transfer/Attempt詳細 | 既存 `GET /api/evaluations/runs/:id` の拡張 | 変更なし（認可済み） | 必要な場合のみ安全なAttemptサマリー列（論理通信状態・費用区分・`httpStatus`・`providerRequestId`・安全な理由コード）を追加。内部 `result` やヘッダー値は返さない |
| 取消 | 既存 `POST /api/runs/:id/cancel` を再利用 | 既存のまま | 未送信Runの取消時は残った予約を全額解放する経路を接続（S7実証済み）。送信開始後の取消は課金保守処理と自動再送なし |
| Rights/Profile管理 | 候補（例 `POST /api/rights-revisions`, `POST /api/provider-profiles/...`） | 根拠・確認者・期限・条件の構造化フィールド | **ownerのみ**（非ownerは403）。初期は管理UIを作らず最小の管理APIまたはCLI/管理者操作で足りるかは判断事項。パス・公開DTOは追加実装前に確定する |

- 共有契約は `packages/shared/src/index.ts` にstrictなZodスキーマとして最小追加する（既存スキーマの変更や `.passthrough()` はしない）。UIは既存の3ペイン・`ConfirmDialog.vue`・`ofetch(..., { retry: 0 })`・GETポーリングを再利用し、新規UIライブラリは追加しない。Confirmボタンの連打はクライアントでも抑止するが、安全性はサーバーの条件付きUPDATEに依存させる。
- **検証範囲の正直な区別**：上記パスでの実Nitro/h3ルート・Better Auth Cookie HTTP往復・Playwrightブラウザからの操作E2Eは今回実装しておらず、PoCではサービス関数層＋実Graphile Worker＋実Guarded Fetch＋ローカルstubで通した設計案である。

## 7. `permissions.sql` の権限案（業務ロールと管理・不変性の分離）

`c2_app` はPoC用の役割名で、製品では既存の `siso_app` を使うかWorker/APIで分けるか（S7で製品の `auth_user` への `FOR SHARE` にUPDATE権限が必要だった点も含め、製品 `permissions.sql` の既存権限を勝手に削らないこと）。

```sql
-- 提案（未適用）。既存の siso の権限は維持しつつ、C2新規表への権限だけを最小化する
-- 不変テーブル（版・追記ログ・台帳履歴・Decision）：SELECT と INSERT のみ
GRANT SELECT, INSERT ON
  siso.rights_rule_revisions,
  siso.artifact_input_relations,
  siso.provider_profile_revisions,
  siso.transfer_decisions,
  siso.attempt_transfer_events,
  siso.budget_ledger_entries
TO siso_app;
REVOKE UPDATE, DELETE ON
  siso.rights_rule_revisions, siso.artifact_input_relations, siso.provider_profile_revisions,
  siso.transfer_decisions, siso.attempt_transfer_events, siso.budget_ledger_entries
FROM siso_app;

-- Previewは SELECT, INSERT のみ。UPDATE は直接権限を与えず SECURITY DEFINER 関数経由のみ
GRANT SELECT, INSERT ON siso.evaluation_previews TO siso_app;
REVOKE ALL ON siso.evaluation_previews FROM PUBLIC; -- INSERT/SELECTは上のGRANTで個別付与し直す

-- 予約の現在状態行：SELECT, INSERT, UPDATE（UPDATEはアプリ内CAS＋状態遷移関数を強制。さらに厳密にするなら関数EXECUTEのみ）
GRANT SELECT, INSERT, UPDATE ON siso.budget_reservations TO siso_app;

-- 管理系のRevision INSERT（Rights/Profile）はさらに SECURITY DEFINER のowner検証関数に限定する案
-- REVOKE INSERT ON siso.rights_rule_revisions, siso.provider_profile_revisions FROM siso_app;
-- その場合は登録関数内部で auth_user.role='owner' AND stopped=false を確認してINSERTする
```

- テーブル所有者（`siso_migrator` 相当のマイグレーション専用ロール）と実行ロール（`siso_app`）を分ける。関数は `SECURITY DEFINER` で `SET search_path = pg_catalog, pg_temp` を固定し、PUBLIC からEXECUTEをREVOKEする既存パターン（`register-ocr-job.sql`）を踏襲する。
- `budgets.limit_cents` の変更（上限の引き上げ・変更）は通常のWorker/APIのUPDATE文では行わず、管理操作関数または管理接続のみに限定し、`budget_ledger_entries` に管理変更の監査行を残す（QA-08 `ensureRow` の上書き欠陥の根絶）。

## 8. Drizzle migration案とrollback／forward-onlyデータ保全手順（作成・適用しない）

### 8.1 移行方針

- スキーマ定義は既存どおり `apps/server/src/db/schema.ts` にDrizzleのテーブル定義を追記し、`drizzle-kit generate` でDDLを生成する（DB-J: Drizzle Kit＋レビュー済みSQL）。Drizzleの自動生成では表現しにくい以下は**レビュー済みの手書きSQL部分をマイグレーションへ追加**して組み合わせる：
  - BEFORE UPDATE不変トリガー、`SECURITY DEFINER` の `consume_preview`・ジョブ登録・予算精算関数、関数の `search_path` 固定と `REVOKE`/`GRANT EXECUTE`
  - 部分UNIQUE索引（`consumed_run_id` 等）・`UNIQUE NULLS NOT DISTINCT`・`CHECK` 制約の意図確認
  - 権限付与（テーブル作成と関数作成の**後**に `permissions.sql` / 権限SQLを適用する順序を固定）
- 既存テーブルの変更は原則ゼロ（予算を `budgets` 1列追加にする場合も `NOT NULL DEFAULT 0` のexpand-only追加で、既存行の意味を書き換えない）。新規追加のRun `kind` やJob識別子は既存の `ocr` / `ocr:evaluate` とは別文字列にしてC1を分離する。`runs` には外部送信専用のkind名（例 `ocr_ai_transfer` と既存 `ocr_evaluate` のどちらを使うかは公開契約・既存評価APIの再利用とのトレードオフ — C1のmockと完全分離するならC2専用kind名が安全で、公開Run DTOのkind表示・履歴クエリの対象にするかを実装前に決める必要がある。本書では責務を区別するため「C2はC1の `ocr:evaluate` Taskや開始POSTを流用せず、専用Taskと専用kindで分離する」案を推す）。

### 8.2 適用手順（将来の承認後にのみ実施）

1. 空DBおよび現行マイグレーション適用済みのクローンDBの両方に対して、Drizzle migrateと権限SQLを実行し、冪等なオブジェクト存在確認と `siso_app` 権限（不変表がUPDATE/DELETEできないこと・`consume_preview` のみ実行できること）をテストする。
2. 実行順序を `Drizzle DDL → 手書き関数・トリガーSQL → permissions.sql` に固定し、関数のGRANT漏れによるデプロイ直後のFail-Closedを防ぐ。
3. 製品Workerのジョブ登録関数はC2のTask名へC1関数を流用せず、C2用の登録関数だけを追加し、`register-ocr-job.sql` のC1関数定義を変更しない。

### 8.3 rollback／forward-onlyデータ保全

- **データ投入後のrollbackは原則行わない（forward-only）**。Preview・Consent・権利版・Profile版・予約台帳・Attemptイベントは研究来歴と金銭上の証跡なので、`DROP TABLE`・`DELETE`・`TRUNCATE` で過去分を消すロールバックを設けない。問題が見つかったら修正版の新しいマイグレーションを前方向に追加する。
- **アプリケーションの切り戻し**：DBスキーマは後方互換（追加のみ・既存列の意味不変）で保ち、不具合時はアプリ側のFeature FlagまたはC2 API/Workerの無効化でC2経路を停止する（DBオブジェクトと記録済み来歴は残す）。このときもC1製品Workerのmock-onlyには影響させない。
- 初回適用自体が失敗した場合はPostgreSQLのマイグレーショントランザクション内で全てROLLBACKされるため、半端な表や関数が残らない（Drizzleのマイグレーション実行方式でトランザクション外DDLが混じらないか事前確認）。
- 非互換な修正（列の型変更・制約の厳格化）はexpand-contractで段階的に行う。過去データのバックフィルを伴う場合も `siso-canon-v1` や旧digestを遡って再計算して上書きせず、新しい列・版を追加して旧版を保存したままにする。

## 9. 外部egress遮断・Guarded Fetchの残余リスク

1. **Docker `internal: true` 依存の限界**：PoCの「禁止時0通信」は、ネットワークレベルの外部経路なし（実測 `ENETUNREACH` / timeout・デフォルトIPv4ルート0）とGuarded Fetchの多層防御の積で確認できた。製品の本番／通常CI環境が同様のinternal networkに置かれていない限り、ローカルstubの受信0件だけでは「別の外部接続先へ出ていない」ことの証明にならない（AI-H10の指摘）。製品でもCIジョブやテスト実行環境のegress制限（ファイアウォール/コンテナネットワーク制限）を併用すべきである。
2. **TLSピン留めの未実測部分**：S5では論理URLのHTTPS・origin・path検査を実施したが、既存 `validateBaseUrl` がHTTP loopbackリテラルのみ許可するため、PoCの物理接続は注入した `lookup` で検査済みのstub IPへ向けた内部HTTPであった。本番の `https.request`（`servername` に論理ホスト名、`rejectUnauthorized: true`）を使った**実TLS証明書検証つきの接続先IPピン留め**は、外部通信0・実Provider禁止の制約から実通信未検証である。実Provider解禁前の別承認ゲート内で、承認された接続先（またはローカルTLS証明書の検証環境）でピン留め接続と証明書検証の両立を必ず確認する必要がある。
3. **DNS・NSSの多様性**：DNS解決はテスト用の注入resolverで行い外部DNSへ問い合わせなかった。実運用の `dns.promises.lookup`（NSS、`/etc/hosts`、DNS結果のTTLと複数A/AAAAの順序）でも「検査は1回・全アドレス評価・そのIPのみを `lookup` コールバックで返す」固定動作を確認する必要がある。特にNodeの `lookup` が `{ all: true }` で呼ばれたときに1個だけ返す実装の副作用（複数候補での接続フォールバック抑止）は意図的な安全策だが、可用性への影響もある。
4. **URLとヘッダーの取り扱い**：リダイレクトは絶対に追わず、リダイレクト元への初回リクエスト自体は1回発生する（追従先の受信は0を確認）。HTTPプロキシ環境変数（`HTTP_PROXY`/`HTTPS_PROXY`）や外部SDK内蔵の独自fetch/Agentは、共通入口の `fetchImpl` 注入を使わない経路から迂回し得るため、製品では使用禁止の静的検査対象に含める。AST検査は静的な直接呼出し・エイリアス・HTTPモジュールimportを対象としており、文字列評価（`eval`・`Function`）や侵害済み依存の内部通信までは防げない（H7の脅威モデルどおり、任意コード実行や侵害済み依存への完全防護は主張しない）。
5. **再認可のTOCTOU**：HTTP中にDBトランザクション/行ロックを持たないため、直前再認可と実際のパケット送出の間に権限・権利が失効する隙間はゼロにできない。失効後に届いた応答については成果確定前の再認可で成果確定を止める既存方式（`permission_revoked`）と、予算の保守精算で被害を抑える。
6. **ジョブ二重実行の可用性リスク**：S6で同一Runに5並行のWorker処理を手動で当てると、HTTPは最大1・精算も最大1を守った一方、生きているWorkerの `dispatch_started` を別の並行Workerが中断扱いで `unknown` に回収し、結果としてArtifactが確定しないケース（`artifactsConfirmed: 0`）が観測された。Graphileの通常のjob lockに依存しつつ、製品では回収処理に無応答猶予時間とlease/fencing識別子（回収時に誰の `dispatch_started` かを識別するトークン）を設けることを提案する。

## 10. PoC証跡の一覧と未実施・制約（索引）

- Stage証跡JSON: `apps/server/poc/c2/evidence/S0.json` 〜 `S8.json`（全て `verdict: "pass"`、最終の統一サービスコードでの再実行済みS4〜S8、S0〜S3も同一ロジック）、`C2-PoC-10.json`、`S9.json`。
- 個別の詳細記録: `docs/s0-s5-summary.md`、`docs/s1-spec.md`、受信hash台帳 `evidence/stub-receiver-ledger.ndjson`（本文・Bearerは含まない）、`evidence/s0-host-facts.json`。
- Stageテスト数: S0:6件、S1:9件、S2:9件、S3:7件、S4:9件（S0〜S4はC2-PoC-10決定前の実行ハーネスで計40件）。S5〜S8はVitestで S5:11件、S6:11件、S7:7件、S8:6件（計35件）がすべて合格。
- 回帰: 既存 `node:test` の `providers.test.ts`・`qa09.test.ts`・`qa10-prompt.test.ts`・`qa10-metrics.test.ts` を実キー除去・DB非使用で実行し **32/32合格**（専用container内wall 約34.6秒）。QA-09 `labels.json` のSHA-256は指定値と一致し不変。C1 mock-onlyはS0/S8のTask単位検証でmock有効・無効とも外部通信0。製品サーバーの `tsc` 型検査も合格（exit 0・wall 約28.2秒）。
- 実施できなかった/意図的に行わなかった項目（詳細は `S9.json.notRunItems`）:
  - 許諾済み実史料のPoC（許諾根拠未確認のため `not-run`）。合成データのみで、DB・ログ・証跡に実史料本文や実画像は存在しない。
  - 実Nitro/Edge HTTP APIルートとPlaywrightブラウザによるE2E（`product.test.ts` は既存QA DBへの書き込みが禁じられているため実行していない）。APIパスと公開契約は未実装の設計案である。
  - 外部公開HTTPSに対する実TLSピン留め通信、製品マイグレーション・権限SQLの製品DBへの適用、製品CIワークフローへのAST検査の組み込み。

## 11. 推奨する次の判断順序（ユーザー承認事項）

1. 最小物理スキーマ（新規8表のうち責務を統合するか・`budgets` への `uncertain_cents` 1列追加と `budget_accounts` 側テーブルのどちらを採るか・C2専用Run kindとTask名の分離）の承認。
2. 不変操作を `SECURITY DEFINER` 関数のみに限定するDB権限設計（`consume_preview`・owner限定の登録関数・精算関数）の範囲と、API/WorkerのDBロール分離方針。
3. C2のNitro API・共有Zod・最小UI接続の実装範囲（C1 preview=true・mock POST・C1 Workerを壊さないゲート付き）と、`ocr_evaluate` 等のkind表現の正式承認。
4. AUTH-EのBetter Auth Access Control pluginを本格導入するか、現行のBAセッション＋`role`/`stopped`＋アプリ権限関数の組合せを正式とするか。
5. C2-PoC-10で提案したVitestの製品配置（rootのdevDependenciesか専用テストパッケージか・バージョン固定値・`test:unit`/`test:integration`/`test:e2e`/`test:security`/`test:all` scriptsの導入）の承認（今回はスクリプト変更なし）。
6. 実Provider送信の解禁ゲートはこのPoCや製品実装の完了だけでは解除せず、全安全機構の製品E2E・実TLSピン留め検証・契約/許諾の人間確認後の**別途明示承認**まで維持する。
