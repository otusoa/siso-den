-- 製品スキーマ `siso` の最小権限（PoC実績 permissions.sql に準拠）
GRANT USAGE ON SCHEMA siso TO siso_app;
GRANT SELECT, INSERT ON siso.sources TO siso_app;
GRANT UPDATE (current_version, updated_at) ON siso.sources TO siso_app;
GRANT SELECT, INSERT ON siso.source_revisions, siso.citations TO siso_app;
GRANT SELECT, INSERT ON siso.original_files TO siso_app;
GRANT SELECT, INSERT, UPDATE ON siso.runs, siso.attempts, siso.budgets TO siso_app;
-- 成果物は本文を不変とし、UPDATE は採用フラグ adopted のみに限定する（DB-F/DB-I・機能5）
REVOKE UPDATE ON siso.artifacts FROM siso_app;
GRANT SELECT, INSERT ON siso.artifacts TO siso_app;
GRANT UPDATE (adopted) ON siso.artifacts TO siso_app;
GRANT SELECT, INSERT, UPDATE ON siso.editorial_series TO siso_app;
GRANT SELECT, INSERT ON siso.artifact_adoptions TO siso_app;
-- ジョブ登録関数の EXECUTE 権限は register-ocr-job.sql に含める（graphile_worker スキーマ作成後に適用）
-- Phase C2: 不変版・追記履歴には UPDATE/DELETE を与えない。関数の EXECUTE は c2-transfer.sql / register-c2-job.sql 適用後に付与する。
GRANT SELECT, INSERT ON
  siso.rights_rule_revisions,
  siso.artifact_input_relations,
  siso.provider_profile_revisions,
  siso.transfer_decisions,
  siso.attempt_transfer_events,
  siso.budget_ledger_entries
TO siso_app;
REVOKE UPDATE, DELETE ON
  siso.rights_rule_revisions,
  siso.artifact_input_relations,
  siso.provider_profile_revisions,
  siso.transfer_decisions,
  siso.attempt_transfer_events,
  siso.budget_ledger_entries
FROM siso_app;

-- Previewは SELECT, INSERT のみ。Consent消費は SECURITY DEFINER の consume_preview() 経由に限定する。
GRANT SELECT, INSERT ON siso.evaluation_previews TO siso_app;
REVOKE UPDATE, DELETE ON siso.evaluation_previews FROM siso_app;
DO $$
BEGIN
  IF to_regprocedure('siso.consume_preview(uuid,text,text,uuid,text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION siso.consume_preview(uuid, text, text, uuid, text) TO siso_app;
  END IF;
END
$$;

GRANT SELECT, INSERT, UPDATE ON siso.budget_reservations TO siso_app;
GRANT SELECT, INSERT, UPDATE ON siso.auth_user, siso.auth_invite TO siso_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON siso.auth_session, siso.auth_verification TO siso_app;
GRANT SELECT, INSERT ON siso.auth_account, siso.auth_bootstrap TO siso_app;
