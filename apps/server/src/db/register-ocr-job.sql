BEGIN;

-- T03実績（poc/jobs/register-revision-job.sql）の形式。
-- graphile_worker のスキーマ適用後（add_job が存在する状態）に適用する。
-- アプリ用ロールは add_job を直接実行せず、この SECURITY DEFINER 関数だけを実行する。
CREATE OR REPLACE FUNCTION siso.register_ocr_job(run_id uuid)
RETURNS bigint
LANGUAGE sql
STRICT
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT (graphile_worker.add_job(
    'ocr:run',
    payload := pg_catalog.json_build_object('runId', run_id),
    max_attempts := 3,
    job_key := pg_catalog.format('ocr:%s', run_id)
  )).id
  FROM siso.runs
  WHERE id = run_id AND kind = 'ocr' AND status = 'pending';
$$;

REVOKE ALL ON FUNCTION siso.register_ocr_job(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION siso.register_ocr_job(uuid) TO siso_app;

COMMIT;
