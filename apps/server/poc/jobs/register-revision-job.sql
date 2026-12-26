BEGIN;

CREATE OR REPLACE FUNCTION siso_poc.register_revision_job(revision_source_id integer, revision_version integer)
RETURNS bigint
LANGUAGE sql
STRICT
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT (graphile_worker.add_job(
    'siso_poc_revision',
    payload := pg_catalog.json_build_object('sourceId', revision_source_id, 'version', revision_version),
    job_key := pg_catalog.format('siso_poc_revision:%s:%s', revision_source_id, revision_version)
  )).id
  FROM siso_poc.revisions
  WHERE source_id = revision_source_id AND version = revision_version;
$$;

REVOKE ALL ON FUNCTION siso_poc.register_revision_job(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION siso_poc.register_revision_job(integer, integer) TO siso_poc_app;

COMMIT;
