import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'postgresql',
  schema: ['./poc/db/schema.ts', './poc/auth/schema.ts', './poc/ai/schema.ts'],
  out: './poc/db/migrations',
  dbCredentials: {
    url: 'postgresql://siso_poc_migrator:poc_migrator_local@127.0.0.1:55432/siso_poc',
  },
})
