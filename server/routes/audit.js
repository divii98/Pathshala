import { Router } from 'express'
import { pool } from '../db.js'
import { requireAuth, requireRole } from '../lib/access.js'

const router = Router()
router.use(requireAuth, requireRole('admin'))

// Read-only. Filters: actorId, actor (email contains), entity, entityId, outcome, from, to (ISO dates).
// Cursor paging: ?before=<id>&limit=<=200. `grafanaUrl` (optional env) lets the UI link rows to their trace.
router.get('/', async (req, res) => {
  const q = req.query
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 50, 1), 200)
  const before = parseInt(q.before, 10)
  const { rows } = await pool.query(
    `SELECT id, at, actor_id, actor_role, actor_email, action, entity, entity_id, status, outcome, ip, user_agent, request_id, trace_id, details
     FROM audit_events
     WHERE ($1::text IS NULL OR actor_id = $1)
       AND ($2::text IS NULL OR entity = $2)
       AND ($3::text IS NULL OR entity_id = $3)
       AND ($4::text IS NULL OR outcome = $4)
       AND ($5::timestamptz IS NULL OR at >= $5)
       AND ($6::timestamptz IS NULL OR at < $6)
       AND ($7::bigint IS NULL OR id < $7)
       AND ($9::text IS NULL OR position(lower($9) in lower(coalesce(actor_email, ''))) > 0)
     ORDER BY id DESC LIMIT $8`,
    [q.actorId || null, q.entity || null, q.entityId || null, q.outcome || null, q.from || null, q.to || null, Number.isInteger(before) ? before : null, limit, q.actor || null]
  )
  res.json({
    items: rows,
    nextBefore: rows.length === limit ? rows[rows.length - 1].id : null,
    grafanaUrl: process.env.GRAFANA_URL || null,
  })
})

// Aggregates for the dashboard cards/charts. ?days=1..90 (default 7).
router.get('/summary', async (req, res) => {
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 90)
  const since = `at >= now() - make_interval(days => $1)`
  const [totals, perDay, actors, actions, entities] = await Promise.all([
    pool.query(`SELECT outcome, count(*)::int AS n FROM audit_events WHERE ${since} GROUP BY outcome`, [days]),
    pool.query(
      `SELECT to_char(date_trunc('day', at), 'YYYY-MM-DD') AS day, count(*)::int AS n,
              count(*) FILTER (WHERE outcome <> 'success')::int AS flagged
       FROM audit_events WHERE ${since} GROUP BY 1 ORDER BY 1`,
      [days]
    ),
    pool.query(
      `SELECT coalesce(actor_email, '(anonymous)') AS actor, count(*)::int AS n
       FROM audit_events WHERE ${since} GROUP BY 1 ORDER BY n DESC LIMIT 5`,
      [days]
    ),
    pool.query(`SELECT action, count(*)::int AS n FROM audit_events WHERE ${since} GROUP BY 1 ORDER BY n DESC LIMIT 8`, [days]),
    pool.query(`SELECT DISTINCT entity FROM audit_events WHERE entity IS NOT NULL ORDER BY 1`),
  ])
  const by = Object.fromEntries(totals.rows.map((r) => [r.outcome, r.n]))
  res.json({
    days,
    totals: { success: by.success ?? 0, denied: by.denied ?? 0, error: by.error ?? 0 },
    perDay: perDay.rows,
    topActors: actors.rows,
    topActions: actions.rows,
    entities: entities.rows.map((r) => r.entity),
  })
})

export default router
