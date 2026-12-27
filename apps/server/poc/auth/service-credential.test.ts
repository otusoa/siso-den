import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { Client } from 'pg'

const database = { host: '127.0.0.1', port: 55432, database: 'siso_poc', connectionTimeoutMillis: 3000 }

test('DBサービス資格情報を分離し、更新後の新規接続は旧資格情報を拒否する', async (t) => {
  const admin = new Client({ ...database, user: 'siso_poc_admin', password: 'poc_admin_local' })
  await admin.connect()
  const role = 't06_service_' + randomBytes(8).toString('hex')
  const oldSecret = randomBytes(24).toString('hex')
  const newSecret = randomBytes(24).toString('hex')
  t.after(async () => {
    try {
      await admin.query(`DROP OWNED BY ${role}`)
      await admin.query(`DROP ROLE IF EXISTS ${role}`)
    } finally {
      await admin.end()
    }
  })
  // SQL識別子と検証用パスワードは、上の固定接頭辞と16進数だけで生成する。
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${oldSecret}'`)
  await admin.query(`GRANT USAGE ON SCHEMA siso_poc TO ${role}`)
  await admin.query(`GRANT SELECT (id, result) ON siso_poc.auth_poc_run TO ${role}`)
  const connect = async (password: string) => {
    const client = new Client({ ...database, user: role, password })
    try {
      await client.connect()
      await client.query('SELECT id, result FROM siso_poc.auth_poc_run LIMIT 1')
      await assert.rejects(client.query('SELECT email FROM siso_poc.auth_user'), { code: '42501' })
      await assert.rejects(client.query('UPDATE siso_poc.auth_poc_run SET result = NULL'), { code: '42501' })
    } finally {
      await client.end()
    }
  }
  await connect(oldSecret)
  await admin.query(`ALTER ROLE ${role} PASSWORD '${newSecret}'`)
  await assert.rejects(connect(oldSecret), { code: '28P01' })
  await connect(newSecret)
})
