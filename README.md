# ParikshaHub

Exam platform for the (fictional) Saptagiri State Recruitment Board, built for the Algohire take-home.
It takes an applicant from **application → fee → seat allocation → admit card → answer sheet scanning → scoring → revised key → normalised marks**, and is built so its invariants hold when parts of it crash, retry, or receive the same message twice.

- **Live URL:** http://136.65.125.211:8080 (admin: `admin` / `admin123`; candidate: `A0000001` / `2000-01-01`)
- **Walkthrough video:** https://drive.google.com/file/d/1MQys8qGs8WMQdRB6-PvD-qrzXdltHhjR/view

## Run it (one command)

Needs only Docker.

```bash
git clone <this repo> && cd parikshahub
docker compose up --build
```

This starts Postgres, Redis, SeaweedFS (S3-compatible object store), a one-shot migration and seed step (450 centres, provisional keys for 3 shifts, and 3,000 demo applicants), 3 services, 3 kinds of worker (2 of the admit-card and scoring workers), the simulators, and the web UI.

| What | URL |
|---|---|
| Web UI | http://localhost:8080 |
| applications service | http://localhost:3001 |
| allocation service | http://localhost:3002 |
| scoring service | http://localhost:3003 |
| simulators (gateway, hub, SMS, WhatsApp, department, faults, clock) | http://localhost:3009 |
| Object store (S3 API) | http://localhost:8333 |

### Demo logins

| Role | Username | Password |
|---|---|---|
| Admin | `admin` | `admin123` |
| Candidate | `A0000001` | `2000-01-01` (candidates log in with roll number + date of birth) |
| Scanning hub | `hub01` | `hub123` |
| Department | `dept01` | `admin123` |

To try the payment flow, use **New application** on the login page (without fee waiver), log in, click **Pay ₹500**, then **complete payment on gateway**.

## Tests, scenarios, load test

```bash
# unit + property tests (random action sequences for allocation and payments)
docker compose run --rm runner npm test

# scenarios end to end against the running system, faults injected, then every invariant checked
docker compose run --rm runner npm run scenario -- all
docker compose run --rm runner npm run scenario -- 2 --seed 7 --n 50000
docker compose run --rm runner npm run scenario -- 4      # kills an admit card worker mid-run

# load test of result lookups (run scenarios 2 and 10 first so there are results)
docker compose run --rm runner npm run load -- --duration 10
```

Scenario order matters only in that 10 and 11 need scored sheets; `all` runs them in a working order (1, 2, 4, 5, 7, 10, 11).

### Kill, restart and scale things yourself

```bash
docker compose up -d --scale admit-card-worker=4 --scale scoring-worker=3
docker compose kill admit-card-worker        # kill workers mid-run; the rest pick up their jobs after 20s
docker compose restart scoring               # services are stateless; the outbox catches up on restart
docker compose logs -f admit-card-worker     # JSON logs; grep a traceId to follow one request
```

Fault switches (also used by the runner):

```bash
curl -XPOST localhost:3009/faults -H 'content-type: application/json' \
  -d '{"gatewayDuplicateCallbacks":2,"gatewayLateCallbackMs":30000,"admitCardWorkerCrashAfter":500}'
curl -XPOST localhost:3009/clock -H 'content-type: application/json' -d '{"at":"2026-12-20T10:00:00+05:30"}'   # tell the system what time it is
```

## Documents

| Document | What is in it |
|---|---|
| [docs/solution.md](docs/solution.md) | Requirements derived, conflicts and decisions, architecture, decision records, scenario status, known gaps, AI use |
| [docs/events.md](docs/events.md) | Every stream: shape, version, producer, consumers, retry rules |
| [docs/openapi.yaml](docs/openapi.yaml) | Every HTTP endpoint |
| [docs/operations.md](docs/operations.md) | Deployment, admit-card release and result-day numbers, what breaks first, monitoring, cost |

## Repository layout

```
src/
  domain/        pure logic, no I/O: allocation, scoring, normalisation, payment rule, event versions
  shared/        outbox, inbox, Redis Streams bus, clock, tracing, auth, storage
  services/      applications, allocation, scoring (HTTP + event consumers)
  workers/       allocation-worker, admit-card-worker, scoring-worker
  simulators/    payment gateway, scanning hub, SMS, WhatsApp, department webhook
  runner/        scenario runner and load test
  db/            Drizzle schema, SQL migrations, seed
tests/           unit and property tests
web/             React + Vite UI (served by nginx)
```
