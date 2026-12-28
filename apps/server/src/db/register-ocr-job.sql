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

-- OCR品質評価（OCR-QA-07）: 固定Task 'ocr:evaluate'・Run IDのみのpayloadで、保留中の ocr_evaluate Run にだけ登録する
CREATE OR REPLACE FUNCTION siso.register_ocr_evaluation_job(run_id uuid)
RETURNS bigint
LANGUAGE sql
STRICT
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT (graphile_worker.add_job(
    'ocr:evaluate',
    payload := pg_catalog.json_build_object('runId', run_id),
    max_attempts := 3,
    job_key := pg_catalog.format('ocr_evaluate:%s', run_id)
  )).id
  FROM siso.runs
  WHERE id = run_id AND kind = 'ocr_evaluate' AND status = 'pending';
$$;

REVOKE ALL ON FUNCTION siso.register_ocr_evaluation_job(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION siso.register_ocr_evaluation_job(uuid) TO siso_app;

-- 翻訳Jobには固定済み入力を参照するRun IDだけを渡す。
CREATE OR REPLACE FUNCTION siso.register_translation_job(run_id uuid)
RETURNS bigint
LANGUAGE sql
STRICT
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT (graphile_worker.add_job(
    'translation:run',
    payload := pg_catalog.json_build_object('runId', run_id),
    max_attempts := 3,
    job_key := pg_catalog.format('translation:%s', run_id)
  )).id
  FROM siso.runs
  WHERE id = run_id AND kind = 'translate' AND status = 'pending';
$$;

REVOKE ALL ON FUNCTION siso.register_translation_job(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION siso.register_translation_job(uuid) TO siso_app;

COMMIT;
