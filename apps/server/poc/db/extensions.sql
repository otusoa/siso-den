CREATE EXTENSION IF NOT EXISTS pgroonga;
CREATE EXTENSION IF NOT EXISTS vector;

BEGIN;
CREATE TABLE poc_search (id integer PRIMARY KEY, body text NOT NULL, embedding vector(2) NOT NULL);
CREATE INDEX poc_search_text ON poc_search USING pgroonga (body);
CREATE INDEX poc_search_vector ON poc_search USING hnsw (embedding vector_l2_ops);
INSERT INTO poc_search VALUES
  (1, '歴史史料の校訂', '[1,0]'),
  (2, '翻訳の見直し', '[0,1]');

SET LOCAL enable_seqscan = off;
EXPLAIN (COSTS OFF) SELECT id FROM poc_search WHERE body &@ '史料';
EXPLAIN (COSTS OFF) SELECT id FROM poc_search ORDER BY embedding <-> '[0,1]' LIMIT 1;

DO $$
BEGIN
  IF (SELECT array_agg(id ORDER BY id) FROM poc_search WHERE body &@ '史料') IS DISTINCT FROM ARRAY[1] THEN
    RAISE EXCEPTION 'PGroonga の検索結果が不一致';
  END IF;
  IF (SELECT id FROM poc_search ORDER BY embedding <-> '[0,1]' LIMIT 1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'pgvector の検索結果が不一致';
  END IF;
END $$;
ROLLBACK;

SELECT current_setting('server_version') AS postgres, extname, extversion
FROM pg_extension WHERE extname IN ('pgroonga', 'vector') ORDER BY extname;
