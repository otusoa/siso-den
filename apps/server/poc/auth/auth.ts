import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError } from 'better-auth/api'
import { createAccessControl } from 'better-auth/plugins/access'
import { username } from 'better-auth/plugins/username'
import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { openPocDatabase } from '../../src/db/poc-connection.ts'
import * as schema from './schema.ts'
import { originalFiles, sources } from '../db/schema.ts'
import { readVerifiedOriginal } from '../storage/originals.ts'

type Database = ReturnType<typeof openPocDatabase>['db']
const credential = z.object({
  username: z.string().trim().min(3).max(30).regex(/^[a-zA-Z0-9_.]+$/).transform((value) => value.toLowerCase()),
  password: z.string().min(15).max(128),
}).strict()
const role = z.enum(['owner', 'researcher', 'member'])
const invitationRole = z.enum(['researcher', 'member'])
const acl = createAccessControl({ invitation: ['issue'], restrictedSource: ['read'] } as const)
const roles = {
  owner: acl.newRole({ invitation: ['issue'], restrictedSource: ['read'] }),
  researcher: acl.newRole({ restrictedSource: ['read'] }),
  member: acl.newRole({}),
}
const digest = (token: string) => createHash('sha256').update(token).digest('hex')
const json = (data: unknown, status = 200) => Response.json(data, {
  status, headers: { 'cache-control': 'no-store' },
})

export function createPocAuth(db: Database, config: { origin: string; secret: string; storageRoot?: string }) {
  function instance(database: Parameters<typeof drizzleAdapter>[0]) {
    return betterAuth({
      baseURL: config.origin,
      basePath: '/api/poc-auth',
      secret: config.secret,
      telemetry: { enabled: false },
      database: drizzleAdapter(database, { provider: 'pg', schema, transaction: false }),
      emailAndPassword: { enabled: true, autoSignIn: false, minPasswordLength: 15 },
      plugins: [username()],
      session: { cookieCache: { enabled: false } },
      user: { additionalFields: {
        role: { type: 'string', input: false, defaultValue: 'member' },
        stopped: { type: 'boolean', input: false, defaultValue: false },
      } },
      databaseHooks: {
        session: { create: { before: async (session) => {
          const [account] = await db.select({ stopped: schema.user.stopped }).from(schema.user)
            .where(eq(schema.user.id, session.userId))
          if (!account || account.stopped) throw new APIError('FORBIDDEN')
        } } },
      },
      rateLimit: { enabled: true, window: 60, max: 25, customRules: {
        '/sign-in/username': { window: 60, max: 10 },
      } },
    })
  }

  const auth = instance(db)
  function mayRead(actor: { role: string; stopped: boolean } | undefined, visibility = 'researcher') {
    const parsed = role.safeParse(actor?.role)
    if (!actor || actor.stopped || !parsed.success) return false
    if (visibility === 'member') return true
    if (visibility === 'owner') return parsed.data === 'owner'
    return visibility === 'researcher' && roles[parsed.data].authorize({ restrictedSource: ['read'] }).success
  }

  async function canReadOriginal(actorId: string) {
    const [actor] = await db.select({ role: schema.user.role, stopped: schema.user.stopped })
      .from(schema.user).where(eq(schema.user.id, actorId))
    return mayRead(actor)
  }

  async function canStartRun(runId: string) {
    const [run] = await db.select().from(schema.authorizationRun).where(eq(schema.authorizationRun.id, runId))
    return !!run && run.result === null && await canReadOriginal(run.actorId)
  }

  async function completeRun(runId: string, result: string) {
    return db.transaction(async (tx) => {
      const [run] = await tx.select().from(schema.authorizationRun)
        .where(eq(schema.authorizationRun.id, runId)).for('update')
      if (!run || run.result !== null) return false
      // 権限変更と成果の確定が同時に進まないよう、コミットまで主体の行を保護する。
      const [actor] = await tx.select().from(schema.user).where(eq(schema.user.id, run.actorId)).for('share')
      if (!mayRead(actor)) return false
      await tx.update(schema.authorizationRun).set({ result }).where(eq(schema.authorizationRun.id, runId))
      return true
    })
  }
  type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

  async function register(tx: Transaction, input: z.infer<typeof credential>, accountRole: z.infer<typeof role>) {
    const { user } = await instance(tx).api.signUpEmail({ body: {
      ...input, name: input.username, email: `${randomUUID()}@siso-den.invalid`,
    } })
    await tx.update(schema.user).set({ role: accountRole }).where(eq(schema.user.id, user.id))
    return user.id
  }

  async function initializeOwner(input: unknown) {
    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(73501)`)
      const [existing] = await tx.select().from(schema.bootstrap).where(eq(schema.bootstrap.key, 'initial-owner'))
      if (existing) return
      const parsed = credential.parse(input)
      const id = await register(tx, parsed, 'owner')
      await tx.insert(schema.bootstrap).values({ key: 'initial-owner' })
      return id
    })
  }

  async function handle(request: Request) {
    const path = new URL(request.url).pathname
    if (request.method === 'POST' && request.headers.get('origin') !== config.origin) {
      return json({ error: 'ORIGIN' }, 403)
    }
    try {
      if (request.method === 'POST' && path === '/api/poc-auth/sign-in/username') {
        const response = await auth.handler(request)
        if (!response.ok) return json({ error: 'SIGN_IN' }, response.status)
        const headers = new Headers({ 'cache-control': 'no-store' })
        for (const value of response.headers.getSetCookie()) headers.append('set-cookie', value)
        return Response.json({ ok: true }, { headers })
      }
      if (request.method === 'POST' && path === '/api/poc-auth/sign-out') return auth.handler(request)
      if (request.method === 'POST' && path === '/api/poc-auth/redeem') {
        const input = credential.extend({ token: z.string().length(43) }).parse(await request.json())
        const id = await db.transaction(async (tx) => {
          const [found] = await tx.update(schema.invite).set({ consumedAt: sql`now()` }).where(and(
            eq(schema.invite.digest, digest(input.token)), isNull(schema.invite.consumedAt),
            isNull(schema.invite.revokedAt), gt(schema.invite.expiresAt, sql`now()`),
          )).returning()
          if (!found) return null
          return register(tx, { username: input.username, password: input.password }, invitationRole.parse(found.role))
        })
        return id ? json({ ok: true }, 201) : json({ error: 'INVITATION' }, 403)
      }
      const invitePath = request.method === 'POST' && path === '/api/poc-auth/invite'
      const sourcePath = request.method === 'GET' && path === '/api/poc-auth/restricted-source'
      const originalId = request.method === 'GET' && config.storageRoot
        ? /^\/api\/poc-auth\/originals\/([^/]+)$/.exec(path)?.[1] : undefined
      if (!invitePath && !sourcePath && !originalId) return json({ error: 'NOT_FOUND' }, 404)
      const session = await auth.api.getSession({ headers: request.headers })
      const actorRole = role.safeParse(session?.user.role)
      if (!session || session.user.stopped || !actorRole.success) return json({ error: 'AUTH' }, 401)
      const access = roles[actorRole.data]
      if (originalId && config.storageRoot) {
        const id = z.uuid().safeParse(originalId)
        if (!id.success) return json({ error: 'NOT_FOUND' }, 404)
        const [found] = await db.select({ entry: originalFiles, visibility: sources.visibility })
          .from(originalFiles).innerJoin(sources, eq(sources.id, originalFiles.sourceId))
          .where(eq(originalFiles.id, id.data))
        if (!found || !mayRead(session.user, found.visibility)) return json({ error: 'NOT_FOUND' }, 404)
        try {
          const bytes = await readVerifiedOriginal(config.storageRoot, found.entry)
          return new Response(new Uint8Array(bytes), { headers: {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment',
            'x-content-type-options': 'nosniff',
            'cache-control': 'private, no-store',
          } })
        } catch {
          return json({ error: 'ORIGINAL_UNAVAILABLE' }, 503)
        }
      }
      if (sourcePath) {
        return access.authorize({ restrictedSource: ['read'] }).success
          ? json({ body: '合成史料' }) : json({ error: 'FORBIDDEN' }, 403)
      }
      if (!access.authorize({ invitation: ['issue'] }).success) return json({ error: 'FORBIDDEN' }, 403)
      const requestedRole = invitationRole.parse((await request.json()).role)
      const token = randomBytes(32).toString('base64url')
      await db.insert(schema.invite).values({
        digest: digest(token), issuedBy: session.user.id, role: requestedRole,
        expiresAt: new Date(Date.now() + 15 * 60_000),
      })
      return json({ token }, 201)
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof SyntaxError) return json({ error: 'INPUT' }, 400)
      if (error instanceof APIError) return json({ error: 'AUTH_REQUEST' }, error.statusCode)
      throw error
    }
  }
  return { handle, initializeOwner, canReadOriginal, canStartRun, completeRun }
}
