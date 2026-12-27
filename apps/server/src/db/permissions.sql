-- 製品スキーマ `siso` の最小権限（PoC実績 permissions.sql に準拠）
GRANT USAGE ON SCHEMA siso TO siso_app;
GRANT SELECT, INSERT ON siso.sources TO siso_app;
GRANT UPDATE (current_version, updated_at) ON siso.sources TO siso_app;
GRANT SELECT, INSERT ON siso.source_revisions, siso.citations TO siso_app;
GRANT SELECT, INSERT ON siso.original_files TO siso_app;
GRANT SELECT, INSERT, UPDATE ON siso.runs, siso.attempts, siso.artifacts, siso.budgets TO siso_app;
-- ジョブ登録関数の EXECUTE 権限は register-ocr-job.sql に含める（graphile_worker スキーマ作成後に適用）
GRANT SELECT, INSERT, UPDATE ON siso.auth_user, siso.auth_invite TO siso_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON siso.auth_session, siso.auth_verification TO siso_app;
GRANT SELECT, INSERT ON siso.auth_account, siso.auth_bootstrap TO siso_app;
