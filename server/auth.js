import { betterAuth } from 'better-auth'
import { pool } from './db.js'
import { writeAudit } from './lib/audit.js'

export const auth = betterAuth({
  database: pool,
  emailAndPassword: { enabled: true },
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: process.env.BETTER_AUTH_URL,
  trustedOrigins: [process.env.BETTER_AUTH_URL].filter(Boolean),
  databaseHooks: {
    session: {
      create: {
        after: async (session, ctx) => {
          // Admin provisioning calls signUpEmail server-side, which also opens a session; that is not a sign-in.
          if (String(ctx?.path ?? '').startsWith('/sign-up')) return
          const { rows } = await pool.query('SELECT email, role FROM "user" WHERE id = $1', [session.userId])
          const xff = ctx?.headers?.get?.('x-forwarded-for')?.split(',')[0].trim()
          await writeAudit({
            actorId: session.userId, actorEmail: rows[0]?.email, actorRole: rows[0]?.role,
            action: 'auth.sign_in', entity: 'session', status: 200, outcome: 'success',
            ip: session.ipAddress || xff || null, userAgent: session.userAgent,
          })
        },
      },
    },
  },
  user: {
    additionalFields: {
      // input:false => clients can never set these; only server code (admin routes) can.
      role: { type: 'string', required: false, defaultValue: 'student', input: false },
      active: { type: 'boolean', required: false, defaultValue: true, input: false },
    },
  },
})
