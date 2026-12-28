-- Phase C2 外部送信安全基盤のトリガー・SECURITY DEFINER関数（forward-only追加）。
-- 適用順序: Drizzle DDL (0000〜0003) -> 本SQL -> permissions.sql
-- graphile_worker.add_job を使うジョブ登録関数は register-c2-job.sql に分離し、Graphileスキーマ適用後に実行する。

BEGIN;

-- Previewの不変列保護と消費後の変更禁止をDBトリガーでも強制する（多層防御）
CREATE OR REPLACE FUNCTION siso.guard_preview_immutability() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.immutable IS DISTINCT FROM OLD.immutable
     OR NEW.preview_digest IS DISTINCT FROM OLD.preview_digest
     OR NEW.payload_digest IS DISTINCT FROM OLD.payload_digest
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'c2_preview_immutable_columns_changed';
  END IF;
  IF OLD.consumed_at IS NOT NULL THEN
    RAISE EXCEPTION 'c2_preview_already_consumed_immutable';
  END IF;
  IF NEW.consumed_at IS NOT NULL AND (NEW.consumed_by IS NULL OR NEW.consumed_run_id IS NULL OR NEW.consented_at IS NULL OR NEW.consented_by IS NULL) THEN
    RAISE EXCEPTION 'c2_preview_consumption_incomplete';
  END IF;
  IF (OLD.consumed_at IS NULL AND OLD.consumed_by IS NOT NULL)
     OR (OLD.idempotency_key IS NOT NULL AND OLD.idempotency_key IS DISTINCT FROM NEW.idempotency_key) THEN
    RAISE EXCEPTION 'c2_preview_consumption_illegal_transition';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS evaluation_previews_immutable_guard ON siso.evaluation_previews;
CREATE TRIGGER evaluation_previews_immutable_guard
BEFORE UPDATE ON siso.evaluation_previews
FOR EACH ROW EXECUTE FUNCTION siso.guard_preview_immutability();

-- Consentの単回消費専用関数。独自COMMITを行わず、呼び出し元のトランザクションに参加する。
-- 呼び出し側（Confirm Tx）で Run・予算予約・Job登録の後に呼び、FALSE なら例外としてTx全体をROLLBACKさせる。
CREATE OR REPLACE FUNCTION siso.consume_preview(
  p_preview_id uuid,
  p_actor text,
  p_preview_digest text,
  p_run_id uuid,
  p_idempotency_key text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  UPDATE siso.evaluation_previews
     SET consented_at = clock_timestamp(),
         consented_by = p_actor,
         consumed_at = clock_timestamp(),
         consumed_by = p_actor,
         consumed_run_id = p_run_id,
         idempotency_key = p_idempotency_key
   WHERE id = p_preview_id
     AND requested_by = p_actor
     AND preview_digest = p_preview_digest
     AND consumed_at IS NULL
     AND expires_at > clock_timestamp();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count = 1;
END
$$;

REVOKE ALL ON FUNCTION siso.consume_preview(uuid, text, text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION siso.consume_preview(uuid, text, text, uuid, text) TO siso_app;

COMMIT;
