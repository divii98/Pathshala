# Observability, audit views and uptime

## Where to look

| Question | Where |
|---|---|
| Who did what? | **Audit log** page in the admin menu (`/audit`), or `GET /api/audit` |
| How did a request run? How slow was it? Which SQL? | Grafana Cloud -> Explore -> Tempo |
| Trends, spikes, failed-login bursts | Grafana dashboard `Pathshala - Audit` (below) |
| Is it up? | Uptime monitor on `/api/health` |

The audit row and the trace share `trace_id`. In the Audit page, expand a row to see it. Set `GRAFANA_URL` (for example
`https://<your-stack>.grafana.net`) on the server and the row gets an **Open in Grafana** link.

## In-app Audit page

Admin only. Summary cards and charts (24 h / 7 d / 30 d), filters (outcome, area, user email, UTC date range), expandable rows with
IP, browser, request id, trace id and the changed values, and "Load older events" paging. Raw actions are shown in plain words via the
`LABELS` map in `src/pages/Audit.jsx`; add a line there when you add a mutating route (unknown actions show the raw `METHOD /route`).

## Grafana dashboard over the audit table

The dashboard (`docs/grafana/audit-dashboard.json`) queries `audit_events` directly through a PostgreSQL data source.

1. **Create a read-only database user limited to the audit table** (run as the Aiven admin). Do not grant access to the rest of the
   schema: Grafana only needs `audit_events`, and the other tables hold student and fee data.

   ```sql
   CREATE ROLE grafana_audit_ro LOGIN PASSWORD '<generate a long random password>';
   GRANT CONNECT ON DATABASE defaultdb TO grafana_audit_ro;
   GRANT USAGE ON SCHEMA public TO grafana_audit_ro;
   GRANT SELECT ON audit_events TO grafana_audit_ro;
   ```

2. **Let Grafana Cloud reach Aiven.** In the Aiven service, add Grafana Cloud's outbound IP ranges for your region to the allowed IP
   list. Grafana publishes them (search "Grafana Cloud allowed IP addresses", region `prod-ap-south-1`). Keep the list as narrow as possible.
3. **Add the data source.** Grafana -> Connections -> Data sources -> PostgreSQL. Host `pg-pathshala-pathshala-db.e.aivencloud.com:19251`,
   database `defaultdb`, user `grafana_audit_ro`, TLS/SSL mode `require` (Aiven uses a private CA, so use `require`, or upload the CA and use
   `verify-full`).
4. **Import the dashboard.** Dashboards -> New -> Import -> upload `docs/grafana/audit-dashboard.json`, pick the PostgreSQL data source
   when asked. If Grafana complains about the plugin id, your version names it `postgres` instead of `grafana-postgresql-datasource`;
   find/replace it in the JSON.
5. **Optional alert:** on the "Denied" stat, alert when it exceeds a threshold over 10 minutes (failed-login bursts).

Panels: actions recorded, denied, server errors, money recorded; events over time by outcome; most active users; actions by type;
denied/failed attempts; sensitive actions (deletes, user/role changes, payments).

The audit table has no PII beyond staff/student emails, IPs and the allow-listed changed values (`role`, `active`, `amount`, ...).
Request bodies and passwords are never stored.

## Load testing

`npm run test:load` (about 3 minutes) or `npm run test:load:quick` (5 s per scenario) runs `load-tests/run.mjs` with autocannon.

- **Safe by construction:** needs `TEST_DATABASE_URL` (env, `load-tests/.env.load`, or `api-tests/.env.api`) and refuses to run if it matches the app's own database. It applies the schema, starts its own server on port 3300 with `NODE_ENV=test` (auth rate limits off, telemetry off), provisions a teacher and a student through the admin API, and never touches production.
- **Scenarios:** health (DB ping), SPA shell, anonymous 401 path, student/teacher/admin read mixes, and admin writes (announcements, which also exercises the audit insert).
- **Gate:** exits non-zero if p99 > `LOAD_MAX_P99_MS` (3000) or more than `LOAD_MAX_ERROR_RATE` (1%) of responses are unexpected. Tunables: `LOAD_DURATION`, `LOAD_CONNECTIONS`, `LOAD_WRITE_CONNECTIONS`.
- **Results:** `load-tests/results/latest.{md,json}` (gitignored). Reference runs are kept in `docs/load-test-results.md`.
- **Automatic:** `.github/workflows/load-test.yml` runs it every Monday 03:00 UTC and on demand (Actions -> Load test -> Run workflow). Add the repository secret `TEST_DATABASE_URL`. Results appear in the run summary and as an artifact.
- **Read the numbers carefully:** database-bound throughput is capped by `pool size (10) / round-trip time`. From a developer machine to Aiven the round trip is about 230 ms, so about 44 req/s is the ceiling for any DB-touching endpoint regardless of code quality. Compare runs from the same place.
