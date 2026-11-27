# Load test reference results

Measured 2026-11-27 from a developer VM to the remote Aiven test database (SELECT 1 round trip about 229 ms, pool max 10). Treat as a baseline for the same setup, not as production capacity.

## Default run (10 connections)

| Scenario | Conn | Requests | Req/s | p50 ms | p97.5 ms | p99 ms | Max ms | Unexpected | Err/timeouts | Result |
|---|---|---|---|---|---|---|---|---|---|---|
| health (DB ping) | 10 | 812 | 41 | 230 | 234 | 1636 | 1672 | 0 | 0 | PASS |
| SPA shell | 10 | 20990 | 1050 | 9 | 13 | 16 | 127 | 0 | 0 | PASS |
| anonymous API (401 path) | 10 | 73463 | 3674 | 2 | 4 | 8 | 36 | 0 | 0 | PASS |
| student read mix | 10 | 170 | 9 | 921 | 2136 | 2147 | 2148 | 0 | 0 | PASS |
| teacher read mix | 10 | 268 | 13 | 693 | 931 | 934 | 1100 | 0 | 0 | PASS |
| admin read mix | 10 | 248 | 12 | 694 | 1514 | 1589 | 1605 | 0 | 0 | PASS |
| admin writes (announcements + audit rows) | 3 | 54 | 3 | 1146 | 1157 | 1193 | 1193 | 0 | 0 | PASS |

## Stress run (25 connections, more than the 10-connection pool)

| Scenario | Conn | Requests | Req/s | p50 ms | p97.5 ms | p99 ms | Max ms | Unexpected | Err/timeouts | Result |
|---|---|---|---|---|---|---|---|---|---|---|
| health (DB ping) | 25 | 815 | 41 | 579 | 1599 | 1841 | 1899 | 0 | 0 | PASS |
| SPA shell | 25 | 25207 | 1260 | 18 | 29 | 40 | 147 | 0 | 0 | PASS |
| anonymous API (401 path) | 25 | 71425 | 3572 | 6 | 13 | 16 | 41 | 0 | 0 | PASS |
| student read mix | 25 | 175 | 9 | 2296 | 4577 | 4607 | 4753 | 0 | 0 | FAIL |
| teacher read mix | 25 | 250 | 13 | 1811 | 2642 | 2658 | 2661 | 0 | 0 | PASS |
| admin read mix | 25 | 234 | 12 | 1754 | 3449 | 3459 | 3492 | 0 | 0 | FAIL |
| admin writes (announcements + audit rows) | 5 | 85 | 4 | 1146 | 1497 | 1499 | 1499 | 0 | 0 | PASS |

## Findings

- **Database latency is the ceiling.** `/api/health` (a bare `SELECT 1`) topped out at 41 req/s, matching 10 pool connections / 0.229 s. Static and non-DB paths did 1,000 to 3,600 req/s with p99 under 20 ms, so the Node and Express layer is not the bottleneck.
- **Past the pool size, latency queues.** At 25 connections the student and admin read mixes exceeded the 3 s p99 gate (4.6 s and 3.5 s) while throughput stayed flat; at 10 connections all scenarios pass.
- **No errors or timeouts** in either run; the 401 path and rate-limit-free `NODE_ENV=test` behaved as expected.
- **Health probe under saturation:** `/api/health` shares the same pool as user traffic and has a 3 s DB timeout. Under heavy load it could report 503 while the app is merely busy. Consider a dedicated single-connection pool for the probe if uptime alerts become noisy.
- **Next experiments:** run from a host in the same region as the database (Railway or a CI runner) for realistic latency, then raise the pool size (`max` in `server/db.js`) and compare.
- Each run adds `load.*@playwright-tests.dev` users, announcements and audit rows to the test database. This accumulates by design, like the other suites.
