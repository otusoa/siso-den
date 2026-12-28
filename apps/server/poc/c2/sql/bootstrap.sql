-- Phase C2 PoC専用DB `siso_c2_poc` 内だけで実行する初期セットアップ。
-- 製品マイグレーション(0000〜0002)を適用したうえで、C2用の最小権限ロールとPoC専用スキーマ `c2_poc` を追加する。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'c2_app') THEN
    CREATE ROLE c2_app LOGIN PASSWORD 'c2_app_poc_only' NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

CREATE SCHEMA IF NOT EXISTS c2_poc AUTHORIZATION c2_admin;

-- 既存 siso テーブルへの権限（src/db/permissions.sql の写し。artifacts本文のUPDATEは与えない）
GRANT USAGE ON SCHEMA siso TO c2_app;
GRANT SELECT, INSERT ON siso.sources, siso.source_revisions, siso.citations, siso.original_files TO c2_app;
GRANT UPDATE (current_version, updated_at) ON siso.sources TO c2_app;
GRANT SELECT, INSERT, UPDATE ON siso.runs, siso.attempts, siso.budgets TO c2_app;
GRANT SELECT, INSERT ON siso.artifacts TO c2_app;
GRANT UPDATE (adopted) ON siso.artifacts TO c2_app;
GRANT SELECT, INSERT, UPDATE ON siso.editorial_series TO c2_app;
GRANT SELECT, INSERT ON siso.artifact_adoptions TO c2_app;
GRANT SELECT, INSERT, UPDATE ON siso.auth_user TO c2_app;

-- 権利版・派生エッジ・Provider Profile版（不変版。業務ロールにはINSERT/SELECTのみ）
CREATE TABLE IF NOT EXISTS c2_poc.rights_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_key text NOT NULL,
  revision_no integer NOT NULL,
  rules jsonb NOT NULL,
  evidence jsonb NOT NULL,
  content_sha256 text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subject_key, revision_no)
);
CREATE TABLE IF NOT EXISTS c2_poc.rights_edges (
  parent_key text NOT NULL,
  child_key text NOT NULL,
  relation text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (parent_key, child_key)
);
CREATE TABLE IF NOT EXISTS c2_poc.provider_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_key text NOT NULL,
  revision_no integer NOT NULL,
  body jsonb NOT NULL,
  content_sha256 text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (profile_key, revision_no)
);

-- Preview不変本体 + Consent消費状態（C2-PoC-05 B案）
CREATE TABLE IF NOT EXISTS c2_poc.previews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  preview_digest text NOT NULL UNIQUE,
  payload_digest text NOT NULL,
  immutable jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  consented_at timestamptz,
  consented_by text,
  consumed_at timestamptz,
  consumed_by text,
  consumed_run_id uuid,
  idempotency_key text UNIQUE
);

-- 不変列の改ざん防止と、消費後の一切の変更禁止をDBトリガーでも強制（管理者ロールに対する多層防御）
CREATE OR REPLACE FUNCTION c2_poc.guard_preview_immutability() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.immutable IS DISTINCT FROM OLD.immutable
     OR NEW.preview_digest IS DISTINCT FROM OLD.preview_digest
     OR NEW.payload_digest IS DISTINCT FROM OLD.payload_digest
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'c2_preview_immutable_columns_changed';
  END IF;
  IF OLD.consumed_at IS NOT NULL THEN
    RAISE EXCEPTION 'c2_preview_already_consumed_immutable';
  END IF;
  IF NEW.consumed_at IS NOT NULL AND (NEW.consumed_by IS NULL OR NEW.consumed_run_id IS NULL OR NEW.consented_at IS NULL OR NEW.consented_by IS NULL) THEN
    RAISE EXCEPTION 'c2_preview_consumption_incomplete';
  END IF;
  IF (OLD.consumed_at IS NULL AND OLD.consumed_by IS NOT NULL)
     OR (OLD.consumed_at IS NOT NULL AND OLD.consumed_at IS DISTINCT FROM NEW.consumed_at) THEN
    RAISE EXCEPTION 'c2_preview_consumption_illegal_transition';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS previews_immutable_guard ON c2_poc.previews;
CREATE TRIGGER previews_immutable_guard
BEFORE UPDATE ON c2_poc.previews
FOR EACH ROW EXECUTE FUNCTION c2_poc.guard_preview_immutability();

-- Policy Decision（Run作成前の拒否も含む最小補助記録・追記のみ）
CREATE TABLE IF NOT EXISTS c2_poc.decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  preview_id uuid,
  run_id uuid,
  attempt_id uuid,
  stage text NOT NULL,
  allowed boolean NOT NULL,
  reason_codes jsonb NOT NULL,
  policy_version text NOT NULL,
  context_sha256 text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 予算台帳：累積枠のPoCスコープ管理＋追記のみのイベント履歴（C2-PoC-08）
CREATE TABLE IF NOT EXISTS c2_poc.budget_accounts (
  budget_id uuid PRIMARY KEY REFERENCES siso.budgets(id) ON DELETE RESTRICT,
  label text NOT NULL UNIQUE,
  limit_cents integer NOT NULL,
  spent_cents integer NOT NULL DEFAULT 0,
  reserved_cents integer NOT NULL DEFAULT 0,
  uncertain_cents integer NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS c2_poc.budget_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL UNIQUE,
  attempt_id uuid,
  budget_id uuid NOT NULL REFERENCES siso.budgets(id) ON DELETE RESTRICT,
  provider_label text NOT NULL,
  reserved_cents integer NOT NULL,
  charged_cents integer,
  state text NOT NULL, -- reserved / released / settled / uncertain
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS c2_poc.budget_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL UNIQUE,
  reservation_id uuid,
  budget_id uuid,
  kind text NOT NULL, -- reserve / release / settle / uncertain / adjust / refund-adjust
  reserved_delta integer NOT NULL DEFAULT 0,
  spent_delta integer NOT NULL DEFAULT 0,
  uncertain_delta integer NOT NULL DEFAULT 0,
  meta jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Attempt状態遷移の追記のみの履歴（現状値は siso.attempts に投影）
CREATE TABLE IF NOT EXISTS c2_poc.attempt_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL REFERENCES siso.attempts(id) ON DELETE RESTRICT,
  event_seq integer NOT NULL,
  comm_state text NOT NULL,
  cost_state text NOT NULL,
  meta jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (attempt_id, event_seq)
);

-- PoC専用権限（不変テーブルと履歴テーブルにはUPDATE/DELETEを与えない）
GRANT USAGE ON SCHEMA c2_poc TO c2_app;
GRANT SELECT, INSERT ON c2_poc.rights_revisions, c2_poc.rights_edges, c2_poc.provider_profiles TO c2_app;
GRANT SELECT, INSERT ON c2_poc.previews TO c2_app;
-- Consent消費列だけを列単位GRANTで更新可能にし、不変列はDB権限で拒否する
GRANT UPDATE (consented_at, consented_by, consumed_at, consumed_by, consumed_run_id, idempotency_key) ON c2_poc.previews TO c2_app;
GRANT SELECT, INSERT ON c2_poc.decisions TO c2_app;
GRANT SELECT, INSERT, UPDATE ON c2_poc.budget_accounts, c2_poc.budget_reservations TO c2_app;
GRANT SELECT, INSERT ON c2_poc.budget_ledger, c2_poc.attempt_events TO c2_app;

-- Graphile Workerへのジョブ登録はSECURITY DEFINER関数経由に限定（同一Tx参加を確認する）
CREATE OR REPLACE FUNCTION c2_poc.register_transfer_job(run_id uuid, job_key text)
RETURNS bigint
LANGUAGE sql
STRICT
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT (graphile_worker.add_job(
    'c2_poc:transfer',
    payload := pg_catalog.json_build_object('runId', run_id),
    max_attempts := 3,
    job_key := job_key
  )).id
  FROM siso.runs
  WHERE id = run_id AND kind = 'ocr_evaluate' AND status = 'pending';
$$;
REVOKE ALL ON FUNCTION c2_poc.register_transfer_job(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION c2_poc.register_transfer_job(uuid, text) TO c2_app;
