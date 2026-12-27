GRANT USAGE ON SCHEMA siso_poc TO siso_poc_app;
GRANT SELECT, INSERT ON siso_poc.sources TO siso_poc_app;
GRANT UPDATE (current_version) ON siso_poc.sources TO siso_poc_app;
GRANT SELECT, INSERT ON siso_poc.revisions, siso_poc.citations TO siso_poc_app;
GRANT SELECT ON siso_poc.original_files TO siso_poc_app;
GRANT SELECT, INSERT, UPDATE ON siso_poc.auth_user, siso_poc.auth_invite TO siso_poc_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON siso_poc.auth_session, siso_poc.auth_verification TO siso_poc_app;
GRANT SELECT, INSERT ON siso_poc.auth_account, siso_poc.auth_bootstrap TO siso_poc_app;
