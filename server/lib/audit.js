import { randomUUID } from 'node:crypto'
import { trace, metrics } from '@opentelemetry/api'
import { pool } from '../db.js'

// Request bodies are NEVER stored wholesale (passwords, marks, student data). Only these keys are copied, because they
// describe *what changed* in a privileged action.
const SAFE_BODY_KEYS = ['role', 'active', 'amount', 'method', 'audience', 'classId', 'class_id', 'subjectId', 'teacherId', 'studentId', 'parentIds']

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
// api no-ops until telemetry.js starts the SDK, so this is safe with telemetry disabled.
const counter = metrics.getMeter('pathshala').createCounter('pathshala.audit.events', { description: 'Audited requests by outcome' })

function clientIp(req) {
  // Behind Railway's proxy the socket address is the proxy; the first X-Forwarded-For hop is the client.
  // It is client-influenceable, so treat it as a hint, not proof.
  if (process.env.NODE_ENV === 'production') {
    const xff = req.headers['x-forwarded-for']
    if (xff) return String(xff).split(',')[0].trim()
  }
  return req.socket?.remoteAddress ?? null
}

/** Insert one audit row. Never throws: auditing must not break (or slow) the request it describes. */
export async function writeAudit(row) {
  try {
    await pool.query(
      `INSERT INTO audit_events (actor_id, actor_role, actor_email, action, entity, entity_id, status, outcome, ip, user_agent, request_id, trace_id, details)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        row.actorId ?? null, row.actorRole ?? null, row.actorEmail ?? null, row.action, row.entity ?? null, row.entityId ?? null,
        row.status ?? 0, row.outcome, row.ip ?? null, row.userAgent?.slice(0, 300) ?? null, row.requestId ?? null, row.traceId ?? null,
        row.details ? JSON.stringify(row.details) : null,
      ]
    )
    counter.add(1, { outcome: row.outcome })
  } catch (err) {
    console.error('audit write failed:', err.code || err.message)
  }
}

/**
 * Express middleware: records every state-changing request that succeeded, was denied (401/403/429) or failed (5xx).
 * Validation noise (400/404/409) is skipped. Actor comes from req.user, which requireAuth sets later in the chain, so the
 * row is written on `finish`. Mount it before the routers (and before Better Auth, to see failed sign-ins).
 */
export function auditMiddleware(req, res, next) {
  const requestId = req.headers['x-request-id']?.toString().slice(0, 64) || randomUUID()
  res.setHeader('x-request-id', requestId)
  if (!MUTATING.has(req.method)) return next()

  const traceId = trace.getActiveSpan()?.spanContext().traceId // captured now, while the request span is active
  res.on('finish', () => {
    const status = res.statusCode
    const outcome = status < 400 ? 'success' : [401, 403, 429].includes(status) ? 'denied' : status >= 500 ? 'error' : null
    if (!outcome) return
    // Successful sign-ins are recorded once, with the actor, by the Better Auth session hook (auth.js).
    if (outcome === 'success' && req.originalUrl.startsWith('/api/auth/sign-in')) return

    const pattern = req.route ? `${req.baseUrl}${req.route.path}` : req.originalUrl.split('?')[0].slice(0, 200)
    const entity = pattern.split('/').filter((s) => s && s !== 'api' && !s.startsWith(':'))[0] ?? null
    const entityId = req.params?.id ?? req.params?.studentId ?? req.params?.classId ?? null
    const body = req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body : {}
    const changed = Object.fromEntries(SAFE_BODY_KEYS.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]))

    writeAudit({
      actorId: req.user?.id, actorRole: req.user?.role, actorEmail: req.user?.email,
      action: `${req.method} ${pattern}`, entity, entityId: entityId === null ? null : String(entityId),
      status, outcome, ip: clientIp(req), userAgent: req.headers['user-agent'], requestId, traceId,
      details: Object.keys(changed).length ? changed : null,
    })
  })
  next()
}
