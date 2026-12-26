CREATE ROLE siso_poc_migrator LOGIN PASSWORD 'poc_migrator_local';
CREATE ROLE siso_poc_app LOGIN PASSWORD 'poc_app_local';
ALTER DATABASE siso_poc OWNER TO siso_poc_migrator;
CREATE SCHEMA siso_poc AUTHORIZATION siso_poc_migrator;
