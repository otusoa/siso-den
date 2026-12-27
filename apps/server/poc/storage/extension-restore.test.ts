import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'

test('別インスタンスに検証用ロール・ACL・PGroonga・pgvector を復元する', (t) => {
  const suffix = randomBytes(6).toString('hex')
  const database = 't05_ext_' + suffix
  const role = 't05_reader_' + suffix
  const source = 'postgres-extensions'
  const target = 'postgres-extensions-restore'
  const admin = 'siso_poc_admin'

  function exec(service: string, args: string[], input?: Buffer) {
    return execFileSync('docker', ['compose', '-f', 'compose.poc.yaml', 'exec', '-T', service, ...args], {
      input, timeout: 20000,
    })
  }
  function query(service: string, statement: string) {
    return exec(service, ['psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', admin, '-d', database, '-c', statement])
      .toString().trim()
  }
  for (const service of [source, target]) {
    exec(service, ['createdb', '-U', admin, '-T', 'template0', database])
    t.after(() => {
      exec(service, ['dropdb', '-U', admin, database])
      exec(service, ['psql', '-v', 'ON_ERROR_STOP=1', '-U', admin, '-d', 'siso_poc', '-c', `DROP ROLE IF EXISTS ${role}`])
    })
  }
  // 名前はテスト専用の固定接頭辞と16進数だけで生成する。
  query(source, `CREATE ROLE ${role} NOLOGIN; CREATE EXTENSION pgroonga; CREATE EXTENSION vector;
    CREATE TABLE samples (title text, embedding vector(2));
    INSERT INTO samples VALUES ('思想往来の合成史料', '[1,0]');
    CREATE INDEX ON samples USING pgroonga (title);
    CREATE INDEX ON samples USING hnsw (embedding vector_l2_ops);
    GRANT SELECT ON samples TO ${role};`)
  const roleArchive = exec(source, ['pg_dumpall', '-U', admin, '-l', database, '--roles-only', '--no-role-passwords'])
    .toString().split(/\r?\n/).filter((line) => line.startsWith(`CREATE ROLE ${role};`) || line.startsWith(`ALTER ROLE ${role} `))
  assert.equal(roleArchive.length, 2)
  exec(target, ['psql', '-v', 'ON_ERROR_STOP=1', '-U', admin, '-d', database],
    Buffer.from(roleArchive.join('\n') + '\n'))
  const archive = exec(source, ['pg_dump', '-U', admin, '-Fc', database])
  exec(target, ['pg_restore', '-U', admin, '--single-transaction', '-d', database], archive)
  const versions = "SELECT extname || ':' || extversion FROM pg_extension WHERE extname IN ('pgroonga','vector') ORDER BY extname"
  assert.equal(query(target, versions), query(source, versions))
  assert.equal(query(target, `SELECT rolcanlogin FROM pg_roles WHERE rolname = '${role}'`), 'f')
  assert.equal(query(target, `SET ROLE ${role}; SELECT title FROM samples WHERE title &@ '史料';`).split('\n').at(-1),
    '思想往来の合成史料')
  assert.equal(query(target, "SELECT embedding <-> '[1,0]'::vector FROM samples"), '0')
  assert.equal(query(target, "SELECT count(*) FROM pg_indexes WHERE tablename = 'samples'"), '2')
})
