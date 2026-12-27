import { defineConfig } from 'drizzle-kit'

// 製品スキーマ (`siso`) 用の設定。PoC (drizzle.poc.config.ts) とは分離する。
export default defineConfig({
  dialect: 'postgresql',
  schema: ['./src/db/schema.ts', './src/auth/schema.ts'],
  out: './src/db/migrations',
  schemaFilter: ['siso'],
  dbCredentials: {
    url: process.env.SISO_DATABASE_URL
      ?? 'postgresql://siso_migrator:siso_migrator_local@127.0.0.1:55433/siso',
  },
})
