BEGIN;

-- C2外部送信専用ジョブ登録関数。C1の siso.register_ocr_evaluation_job / Task 'ocr:evaluate' とは分離する。
-- Task名 'c2:transfer' 固定・payloadは runId のみ・Run kind は 'ocr_ai_transfer' の pending Run のみ許可する。
CREATE OR REPLACE FUNCTION siso.register_c2_transfer_job(run_id uuid, job_key text)
RETURNS bigint
LANGUAGE sql
STRICT
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT (graphile_worker.add_job(
    'c2:transfer',
    payload := pg_catalog.json_build_object('runId', run_id),
    max_attempts := 3,
    job_key := job_key
  )).id
  FROM siso.runs
  WHERE id = run_id AND kind = 'ocr_ai_transfer' AND status = 'pending';
$$;

REVOKE ALL ON FUNCTION siso.register_c2_transfer_job(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION siso.register_c2_transfer_job(uuid, text) TO siso_app;

COMMIT;
