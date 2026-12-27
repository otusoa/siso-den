CREATE ROLE siso_migrator LOGIN PASSWORD 'siso_migrator_local';
CREATE ROLE siso_app LOGIN PASSWORD 'siso_app_local';
ALTER DATABASE siso OWNER TO siso_migrator;
CREATE SCHEMA siso AUTHORIZATION siso_migrator;
