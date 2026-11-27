// Load test runner. Usage: npm --prefix load-tests test   (or `test:quick` for a 5 s smoke run)
//
// Safety, same rules as api-tests/: it needs TEST_DATABASE_URL (env var, load-tests/.env.load, or api-tests/.env.api) and refuses to
// run if that resolves to the same host/port/database as the app's own DATABASE_URL (shell or ../.env). It starts its own server
// with NODE_ENV=test (auth rate limits off) and never targets an already-running one.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import autocannon from 'autocannon'
import dotenv from 'dotenv'

const here = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(here, '..')
const quick = process.argv.includes('--quick')

// ---- config (all overridable by env) ----
const PORT = Number(process.env.LOAD_PORT || 3300)
const BASE = `http://localhost:${PORT}`
const DURATION = Number(process.env.LOAD_DURATION || (quick ? 5 : 20)) // seconds per scenario
const CONNECTIONS = Number(process.env.LOAD_CONNECTIONS || (quick ? 5 : 10))
const WRITE_CONNECTIONS = Number(process.env.LOAD_WRITE_CONNECTIONS || (quick ? 2 : 3))
const MAX_P99_MS = Number(process.env.LOAD_MAX_P99_MS || 3000) // pass/fail gate; remote DB latency dominates, so keep it generous
const MAX_ERROR_RATE = Number(process.env.LOAD_MAX_ERROR_RATE || 0.01)
const ADMIN = { email: 'load.admin@playwright-tests.dev', password: 'LoadAdmin!2345', name: 'Load Test Admin' }
const PASSWORD = 'LoadTest!2345'

// ---- database isolation guard ----
dotenv.config({ path: path.join(here, '.env.load'), quiet: true })
dotenv.config({ path: path.join(appDir, 'api-tests', '.env.api'), quiet: true })
const testUrl = process.env.TEST_DATABASE_URL
if (!testUrl) fail('TEST_DATABASE_URL is not set (env var, load-tests/.env.load, or api-tests/.env.api).')
const identity = (url) => {
  const u = new URL(url)
  return `${u.hostname.toLowerCase().replace('-pooler', '')}:${u.port || '5432'}${u.pathname.replace(/\/+$/, '').toLowerCase()}`
}
const appUrls = [process.env.DATABASE_URL]
try { appUrls.push(dotenv.parse(fs.readFileSync(path.join(appDir, '.env'))).DATABASE_URL) } catch { /* no app .env (CI) */ }
for (const u of appUrls.filter(Boolean)) {
  if (identity(u) === identity(testUrl)) fail('TEST_DATABASE_URL points at the same database as the app. Refusing to load-test real data.')
}

function fail(msg) { console.error(`\n${msg}\n`); process.exit(2) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const redact = (s) => String(s).split(testUrl).join('***')

// ---- start the app on the test database ----
const env = {
  ...process.env,
  DATABASE_URL: testUrl, PORT: String(PORT), BETTER_AUTH_URL: BASE, NODE_ENV: 'test',
  BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET || 'load-test-secret-not-for-production-use-0123456789',
  ADMIN_NAME: ADMIN.name, ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password,
  // Empty (not unset) so dotenv cannot pull real integration settings from the app's .env.
  STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '', SMTP_HOST: '', OTEL_EXPORTER_OTLP_ENDPOINT: '',
}
console.log(`Applying schema to the test database (db:setup)…`)
const setup = spawnSync('node', ['server/db/migrate.js'], { cwd: appDir, env, encoding: 'utf8' })
if (setup.status !== 0) fail(`db:setup failed:\n${redact(setup.stdout)}\n${redact(setup.stderr)}`)

console.log(`Starting app on ${BASE} (NODE_ENV=test)…`)
const server = spawn('node', ['server/index.js'], { cwd: appDir, env, stdio: ['ignore', 'pipe', 'pipe'] })
let serverLog = ''
server.stdout.on('data', (d) => { serverLog += d })
server.stderr.on('data', (d) => { serverLog += d })
const stop = () => { try { server.kill() } catch { /* already gone */ } }
process.on('exit', stop)
process.on('SIGINT', () => { stop(); process.exit(130) })

for (let i = 0; i < 90; i++) {
  try { if ((await fetch(`${BASE}/api/auth/ok`)).ok) break } catch { /* not up yet */ }
  if (i === 89) { stop(); fail(`Server did not start:\n${redact(serverLog).slice(-1500)}`) }
  await sleep(1000)
}

// ---- helpers ----
async function signIn(email, password) {
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE }, body: JSON.stringify({ email, password }),
  })
  if (!res.ok) throw new Error(`sign-in failed for ${email}: ${res.status}`)
  return res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
}
async function api(cookie, method, url, body) {
  const res = await fetch(BASE + url, {
    method, headers: { 'Content-Type': 'application/json', Origin: BASE, Cookie: cookie }, body: body ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

let results = []
let exitCode = 0
try {
  // ---- provision users through the public admin API ----
  // A fresh database gets ADMIN from db:setup; the shared test DB already has the API suite's admin, so fall back to it.
  let adminCookie
  for (const a of [ADMIN, { email: 'api.admin@playwright-tests.dev', password: 'ApiAdmin!2345' }]) {
    try { adminCookie = await signIn(a.email, a.password); break } catch { /* try next */ }
  }
  if (!adminCookie) throw new Error('No admin account could sign in on the test database.')
  const stamp = Date.now()
  async function makeUser(role, extra = {}) {
    const email = `load.${role}.${stamp}@playwright-tests.dev`
    const r = await api(adminCookie, 'POST', '/api/users', { name: `Load ${role}`, email, password: PASSWORD, role, ...extra })
    if (r.status !== 201) throw new Error(`create ${role}: ${r.status} ${JSON.stringify(r.body)}`)
    return signIn(email, PASSWORD)
  }
  const studentCookie = await makeUser('student', { student: { admission_no: `LOAD-${stamp}` } })
  const teacherCookie = await makeUser('teacher')

  // ---- pre-flight: keep only paths that return 2xx for that persona, so the numbers measure load and not setup mistakes ----
  async function usable(cookie, paths) {
    const ok = []
    for (const p of paths) {
      const r = await api(cookie, 'GET', p)
      if (r.status >= 200 && r.status < 300) ok.push(p)
      else console.warn(`  skipping ${p} (pre-flight returned ${r.status})`)
    }
    return ok
  }
  const studentPaths = await usable(studentCookie, ['/api/me', '/api/dashboard', '/api/timetable', '/api/attendance/student', '/api/grades/student', '/api/fees', '/api/assignments', '/api/announcements'])
  const teacherPaths = await usable(teacherCookie, ['/api/me', '/api/dashboard', '/api/timetable', '/api/assignments', '/api/announcements'])
  const adminPaths = await usable(adminCookie, ['/api/me', '/api/dashboard', '/api/users', '/api/classes', '/api/subjects', '/api/announcements'])

  // ---- scenarios ----
  const reads = (cookie, paths) => paths.map((p) => ({ method: 'GET', path: p, headers: { cookie, origin: BASE } }))
  const scenarios = [
    { name: 'health (DB ping)', connections: CONNECTIONS, requests: [{ method: 'GET', path: '/api/health' }] },
    { name: 'SPA shell', connections: CONNECTIONS, requests: [{ method: 'GET', path: '/' }] },
    { name: 'anonymous API (401 path)', connections: CONNECTIONS, expect401: true, requests: [{ method: 'GET', path: '/api/dashboard' }] },
    { name: 'student read mix', connections: CONNECTIONS, requests: reads(studentCookie, studentPaths) },
    { name: 'teacher read mix', connections: CONNECTIONS, requests: reads(teacherCookie, teacherPaths) },
    { name: 'admin read mix', connections: CONNECTIONS, requests: reads(adminCookie, adminPaths) },
    {
      name: 'admin writes (announcements + audit rows)', connections: WRITE_CONNECTIONS,
      requests: [{
        method: 'POST', path: '/api/announcements', headers: { cookie: adminCookie, origin: BASE, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Load test notice', body: 'Generated by load-tests; safe to ignore.', audience: 'all' }),
      }],
    },
  ].filter((s) => s.requests.length > 0)

  console.log(`\n${scenarios.length} scenarios, ${DURATION}s each, ${CONNECTIONS} connections (${WRITE_CONNECTIONS} for writes)\n`)
  for (const s of scenarios) {
    process.stdout.write(`> ${s.name} … `)
    const r = await autocannon({ url: BASE, connections: s.connections, duration: DURATION, requests: s.requests, timeout: 30 })
    const total = r.requests.total || 1
    const good = s.expect401 ? r['4xx'] : r['2xx']
    const bad = total - good // anything that is not the expected status class
    const row = {
      scenario: s.name, connections: s.connections, requests: total,
      rps: Math.round(r.requests.average), p50: r.latency.p50, p97_5: r.latency.p97_5, p99: r.latency.p99, max: r.latency.max,
      unexpected: bad, errors: r.errors, timeouts: r.timeouts, errorRate: +(((bad + r.errors + r.timeouts) / total)).toFixed(4),
    }
    row.pass = row.errorRate <= MAX_ERROR_RATE && row.p99 <= MAX_P99_MS
    results.push(row)
    console.log(`${row.rps} req/s, p99 ${row.p99} ms, errors ${(row.errorRate * 100).toFixed(2)}% ${row.pass ? 'PASS' : 'FAIL'}`)
  }
  exitCode = results.every((r) => r.pass) ? 0 : 1
} catch (err) {
  console.error(`\nLoad test aborted: ${redact(err.message)}`)
  console.error(redact(serverLog).slice(-800))
  exitCode = 2
} finally {
  stop()
}

// ---- report ----
if (results.length) {
  const outDir = path.join(here, 'results')
  fs.mkdirSync(outDir, { recursive: true })
  const meta = { at: new Date().toISOString(), node: process.version, durationPerScenarioSec: DURATION, connections: CONNECTIONS, maxP99Ms: MAX_P99_MS, maxErrorRate: MAX_ERROR_RATE, quick }
  const md = [
    `# Load test results`, ``,
    `Run: ${meta.at} | Node ${meta.node} | ${DURATION}s per scenario | ${CONNECTIONS} connections (${WRITE_CONNECTIONS} for writes)`,
    `Gate: p99 <= ${MAX_P99_MS} ms and unexpected-response rate <= ${MAX_ERROR_RATE * 100}%. App and load generator ran on the same machine; the database is remote, so latency includes the network round trip.`,
    ``, `| Scenario | Conn | Requests | Req/s | p50 ms | p97.5 ms | p99 ms | Max ms | Unexpected | Err/timeouts | Result |`, `|---|---|---|---|---|---|---|---|---|---|---|`,
    ...results.map((r) => `| ${r.scenario} | ${r.connections} | ${r.requests} | ${r.rps} | ${r.p50} | ${r.p97_5} | ${r.p99} | ${r.max} | ${r.unexpected} | ${r.errors + r.timeouts} | ${r.pass ? 'PASS' : 'FAIL'} |`),
    ``,
  ].join('\n')
  fs.writeFileSync(path.join(outDir, 'latest.json'), JSON.stringify({ meta, results }, null, 2))
  fs.writeFileSync(path.join(outDir, 'latest.md'), md)
  console.log(`\n${md}\nSaved to load-tests/results/latest.{md,json}`)
}
process.exit(exitCode)
