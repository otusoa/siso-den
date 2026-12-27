import { boolean, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core'

const schema = pgSchema('siso_poc')
const time = (name: string) => timestamp(name, { withTimezone: true })

export const user = schema.table('auth_user', {
  id: text().primaryKey(), name: text().notNull(), email: text().notNull().unique(),
  emailVerified: boolean('email_verified').notNull(), image: text(),
  createdAt: time('created_at').notNull(), updatedAt: time('updated_at').notNull(),
  username: text().unique(), displayUsername: text('display_username'),
  role: text().notNull().default('member'), stopped: boolean().notNull().default(false),
})

export const session = schema.table('auth_session', {
  id: text().primaryKey(), expiresAt: time('expires_at').notNull(), token: text().notNull().unique(),
  createdAt: time('created_at').notNull(), updatedAt: time('updated_at').notNull(),
  ipAddress: text('ip_address'), userAgent: text('user_agent'),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
})

export const account = schema.table('auth_account', {
  id: text().primaryKey(), accountId: text('account_id').notNull(), providerId: text('provider_id').notNull(),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'), refreshToken: text('refresh_token'), idToken: text('id_token'),
  accessTokenExpiresAt: time('access_token_expires_at'), refreshTokenExpiresAt: time('refresh_token_expires_at'),
  scope: text(), password: text(), createdAt: time('created_at').notNull(), updatedAt: time('updated_at').notNull(),
})

export const verification = schema.table('auth_verification', {
  id: text().primaryKey(), identifier: text().notNull(), value: text().notNull(),
  expiresAt: time('expires_at').notNull(), createdAt: time('created_at').notNull(), updatedAt: time('updated_at').notNull(),
})

export const invite = schema.table('auth_invite', {
  digest: text().primaryKey(),
  issuedBy: text('issued_by').notNull().references(() => user.id),
  role: text().notNull(),
  expiresAt: time('expires_at').notNull(),
  revokedAt: time('revoked_at'),
  consumedAt: time('consumed_at'),
})

export const bootstrap = schema.table('auth_bootstrap', { key: text().primaryKey() })

export const authorizationRun = schema.table('auth_poc_run', {
  id: uuid().defaultRandom().primaryKey(),
  actorId: text('actor_id').notNull().references(() => user.id),
  result: text(),
})
