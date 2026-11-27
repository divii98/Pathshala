import { Fragment, useState } from 'react'
import { api } from '../api'
import { Alert, Badge, Bar, Card, Empty, Field, Loading, Stat, useAction, useLoad } from '../components/ui'

// Human wording for the raw "METHOD /route" strings the server records. Unknown actions fall back to the raw string.
const LABELS = {
  'auth.sign_in': 'Signed in',
  'POST /api/auth/*splat': 'Sign-in attempt',
  'POST /api/auth/sign-up/*splat': 'Sign-up attempt (blocked)',
  'POST /api/users': 'Created user',
  'PATCH /api/users/:id': 'Updated user',
  'DELETE /api/users/:id': 'Deleted user',
  'PUT /api/users/students/:studentId/parents': 'Linked parents to student',
  'POST /api/fees': 'Created fee',
  'DELETE /api/fees/:id': 'Deleted fee',
  'POST /api/fees/:id/payments': 'Recorded payment',
  'POST /api/fees/:id/checkout': 'Started online payment',
  'POST /api/webhooks/stripe': 'Stripe webhook',
  'PUT /api/attendance/class/:classId': 'Saved attendance',
  'POST /api/timetable': 'Added timetable slot',
  'DELETE /api/timetable/:id': 'Deleted timetable slot',
  'POST /api/grades/assessments': 'Created assessment',
  'DELETE /api/grades/assessments/:id': 'Deleted assessment',
  'PUT /api/grades/assessments/:id/grades': 'Saved grades',
  'POST /api/assignments': 'Created assignment',
  'DELETE /api/assignments/:id': 'Deleted assignment',
  'POST /api/assignments/:id/submit': 'Submitted assignment',
  'PUT /api/assignments/:id/submissions/:studentId': 'Graded submission',
  'POST /api/announcements': 'Posted announcement',
  'DELETE /api/announcements/:id': 'Deleted announcement',
  'POST /api/classes': 'Created class',
  'PATCH /api/classes/:id': 'Updated class',
  'DELETE /api/classes/:id': 'Deleted class',
  'POST /api/subjects': 'Created subject',
  'DELETE /api/subjects/:id': 'Deleted subject',
  'PUT /api/class-subjects': 'Assigned teacher to class subject',
  'DELETE /api/class-subjects/:id': 'Removed class subject',
  'PATCH /api/students/:id': 'Updated student',
}
const label = (action) => LABELS[action] ?? action
const TONE = { success: 'ok', denied: 'warn', error: 'bad' }
const when = (at) => new Date(at).toLocaleString()

// Opens the trace in Grafana Cloud Explore (Tempo). Needs GRAFANA_URL on the server; uid is Grafana Cloud's default.
function traceLink(base, traceId) {
  const left = { datasource: 'grafanacloud-traces', queries: [{ refId: 'A', queryType: 'traceql', query: traceId }], range: { from: 'now-7d', to: 'now' } }
  return `${base.replace(/\/$/, '')}/explore?left=${encodeURIComponent(JSON.stringify(left))}`
}

function Detail({ row, grafanaUrl }) {
  return (
    <div className="audit-detail">
      <div><span className="muted">HTTP status</span> {row.status}</div>
      <div><span className="muted">Raw action</span> <code>{row.action}</code></div>
      {row.actor_id && <div><span className="muted">User id</span> <code>{row.actor_id}</code></div>}
      {row.ip && <div><span className="muted">IP</span> {row.ip}</div>}
      {row.user_agent && <div><span className="muted">Browser</span> {row.user_agent}</div>}
      {row.request_id && <div><span className="muted">Request id</span> <code>{row.request_id}</code></div>}
      {row.trace_id && (
        <div>
          <span className="muted">Trace</span> <code>{row.trace_id}</code>{' '}
          {grafanaUrl && <a href={traceLink(grafanaUrl, row.trace_id)} target="_blank" rel="noreferrer">Open in Grafana</a>}
        </div>
      )}
      {row.details && <div><span className="muted">Changed values</span><pre>{JSON.stringify(row.details, null, 2)}</pre></div>}
    </div>
  )
}

const blank = { outcome: '', entity: '', actor: '', from: '', to: '' }
const nextDay = (d) => {
  const t = new Date(`${d}T00:00:00Z`)
  t.setUTCDate(t.getUTCDate() + 1)
  return t.toISOString().slice(0, 10)
}

export default function Audit() {
  const [days, setDays] = useState(7)
  const [f, setF] = useState(blank)
  const [open, setOpen] = useState(null)
  const [extra, setExtra] = useState({ qs: '', items: [], next: undefined })
  const more = useAction()

  const summary = useLoad(() => api.get(`/api/audit/summary?days=${days}`), [days])
  const params = new URLSearchParams()
  if (f.outcome) params.set('outcome', f.outcome)
  if (f.entity) params.set('entity', f.entity)
  if (f.actor.trim()) params.set('actor', f.actor.trim())
  if (f.from) params.set('from', f.from)
  if (f.to) params.set('to', nextDay(f.to)) // the API's upper bound is exclusive, the date picker's is inclusive
  const qs = params.toString()
  const list = useLoad(() => api.get(`/api/audit?${qs}${qs ? '&' : ''}limit=50`), [qs])

  const sameQuery = extra.qs === qs
  const items = [...(list.data?.items ?? []), ...(sameQuery ? extra.items : [])]
  const next = sameQuery && extra.next !== undefined ? extra.next : list.data?.nextBefore
  const grafanaUrl = list.data?.grafanaUrl

  const loadMore = () =>
    more.run(async () => {
      const page = await api.get(`/api/audit?${qs}${qs ? '&' : ''}limit=50&before=${next}`)
      setExtra({ qs, items: [...(sameQuery ? extra.items : []), ...page.items], next: page.nextBefore })
    }, '')
  const refresh = () => { setExtra({ qs: '', items: [], next: undefined }); list.reload(); summary.reload() }
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })

  const s = summary.data
  const maxDay = Math.max(1, ...(s?.perDay ?? []).map((d) => d.n))
  const maxActor = Math.max(1, ...(s?.topActors ?? []).map((a) => a.n))
  const maxAction = Math.max(1, ...(s?.topActions ?? []).map((a) => a.n))

  return (
    <>
      <h1>Audit log</h1>
      <p className="muted">Every change, denied attempt and server error, with who did it. Read-only and append-only.</p>

      <div className="tabs">
        {[[1, '24 hours'], [7, '7 days'], [30, '30 days']].map(([d, text]) => (
          <button key={d} className={days === d ? 'on' : ''} onClick={() => setDays(d)}>{text}</button>
        ))}
      </div>
      <Loading state={summary} />
      {s && (
        <>
          <div className="grid cols-4">
            <Stat label="Actions recorded" value={s.totals.success + s.totals.denied + s.totals.error} hint={`last ${s.days} day(s)`} />
            <Stat label="Successful changes" value={s.totals.success} tone="ok" />
            <Stat label="Denied (401/403/429)" value={s.totals.denied} tone={s.totals.denied ? 'bad' : ''} hint="failed logins, blocked access" />
            <Stat label="Server errors" value={s.totals.error} tone={s.totals.error ? 'bad' : ''} />
          </div>
          <div className="grid cols-2" style={{ marginTop: '1rem' }}>
            <Card title="Activity by day (UTC)">
              {s.perDay.length === 0 && <Empty>No activity in this period.</Empty>}
              {s.perDay.map((d) => (
                <div key={d.day} className="audit-bar">
                  <span className="muted">{d.day}</span>
                  <Bar value={d.n} max={maxDay} />
                  <span>{d.n}{d.flagged ? <> <Badge tone="warn">{d.flagged} flagged</Badge></> : null}</span>
                </div>
              ))}
            </Card>
            <Card title="Most active users">
              {s.topActors.length === 0 && <Empty>None.</Empty>}
              {s.topActors.map((a) => (
                <div key={a.actor} className="audit-bar">
                  <span>{a.actor}</span>
                  <Bar value={a.n} max={maxActor} />
                  <span>{a.n}</span>
                </div>
              ))}
            </Card>
            <Card title="Most common actions">
              {s.topActions.map((a) => (
                <div key={a.action} className="audit-bar">
                  <span>{label(a.action)}</span>
                  <Bar value={a.n} max={maxAction} />
                  <span>{a.n}</span>
                </div>
              ))}
            </Card>
          </div>
        </>
      )}

      <Card title="Events" actions={<button className="btn ghost small" onClick={refresh}>Refresh</button>}>
        <div className="form">
          <Field label="Outcome">
            <select value={f.outcome} onChange={set('outcome')}>
              <option value="">All</option><option value="success">Success</option><option value="denied">Denied</option><option value="error">Error</option>
            </select>
          </Field>
          <Field label="Area">
            <select value={f.entity} onChange={set('entity')}>
              <option value="">All</option>
              {(s?.entities ?? []).map((e) => <option key={e}>{e}</option>)}
            </select>
          </Field>
          <Field label="User email contains"><input value={f.actor} onChange={set('actor')} placeholder="e.g. admin@" /></Field>
          <Field label="From (UTC)"><input type="date" value={f.from} onChange={set('from')} /></Field>
          <Field label="To (UTC)"><input type="date" value={f.to} onChange={set('to')} /></Field>
          <button className="btn ghost" onClick={() => setF(blank)}>Clear</button>
        </div>
        <Loading state={list} />
        <Alert>{more.error}</Alert>
        {list.data && items.length === 0 && <Empty>No events match.</Empty>}
        {items.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead><tr><th>When</th><th>Who</th><th>What</th><th>Record</th><th>Outcome</th><th>IP</th></tr></thead>
              <tbody>
                {items.map((r) => (
                  <Fragment key={r.id}>
                    <tr className="clickable" onClick={() => setOpen(open === r.id ? null : r.id)} aria-expanded={open === r.id}>
                      <td>{when(r.at)}</td>
                      <td>{r.actor_email ?? <span className="muted">anonymous</span>} {r.actor_role && <span className={`role role-${r.actor_role}`}>{r.actor_role}</span>}</td>
                      <td>{label(r.action)}</td>
                      <td>{r.entity ? `${r.entity}${r.entity_id ? ` #${r.entity_id}` : ''}` : ''}</td>
                      <td><Badge tone={TONE[r.outcome]}>{r.outcome} {r.status || ''}</Badge></td>
                      <td>{r.ip}</td>
                    </tr>
                    {open === r.id && <tr><td colSpan={6}><Detail row={r} grafanaUrl={grafanaUrl} /></td></tr>}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {next && <button className="btn ghost" disabled={more.busy} onClick={loadMore}>{more.busy ? 'Loading…' : 'Load older events'}</button>}
      </Card>
    </>
  )
}
