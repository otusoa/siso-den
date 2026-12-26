GRANT USAGE ON SCHEMA siso_poc TO siso_poc_app;
GRANT SELECT, INSERT ON siso_poc.sources TO siso_poc_app;
GRANT UPDATE (current_version) ON siso_poc.sources TO siso_poc_app;
GRANT SELECT, INSERT ON siso_poc.revisions, siso_poc.citations TO siso_poc_app;
