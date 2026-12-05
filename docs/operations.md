# Operations

## Deployed setup (demo)

The demo deployment is the same `docker-compose.yml` on one VM: 2 vCPU, 4 GB RAM, behind Caddy/nginx with TLS. Only the `web` container (port 8080) is exposed publicly; it proxies `/api/*` and `/verify/*` to the services.

Production shape:
- **Managed Postgres:** primary plus one read replica.
- **Managed Redis:** with AOF, `noeviction`.
- **S3:** with a CDN in front of admit cards.
- **Containers:** services and workers as separate autoscaled groups (ECS/Kubernetes), one per ROLE.

## Measured numbers (this repo, 2 vCPU laptop-class VM, everything on one box)

| What | Number | How measured |
|---|---|---|
| Allocation, 23,000 candidates, 450 centres | ~1 s compute; ~4 s including writes | Scenario 2 logs |
| Admit card PDFs | ~110 cards/s with 2 workers sharing 2 vCPU | Scenario 4: 23,002 cards in ~3.5 min, with one worker killed partway |
| Admit card PDFs on the live VM (GCP e2-medium, 2 shared vCPU) | ~25 cards/s: 23,000 cards took ~16 min | Scenario 4 on the deployed box |
| Sheet ingestion + scoring | ~23,000 sheets uploaded, scored and normalised in ~60 s | Scenario 10 |
| Result lookups (`/candidates/:id/marks`, straight from Postgres) | **~280 req/s flat**. p50 36 ms at 10 connections, rising to 336 ms at 100 and 701 ms at 200. Zero errors. | `npm run load` |

The load test shows where it struggles: throughput stops growing at about 10 to 50 concurrent connections, and latency grows linearly after that. The bottleneck is Postgres on a shared 2-vCPU box. That is why result day must **not** be served from the scoring database (see below).

## Admit card release (9 lakh cards, 9 lakh downloads in 48h)

- **Generation:** about 1 card per 18 ms of one vCPU. 9 lakh cards ≈ 4.5 CPU-hours, so **16 vCPUs of admit-card workers finish in ~20 minutes**. Generate *before* announcing release, so downloads hit READY cards.
- **Queue drain:** 4,500 bulk jobs of 200 cards each. Workers pull at their own pace (back-pressure is built in, because nothing is pushed). Urgent reissues are always read first.
- **Downloads:** 9 lakh in 48h averages about 5/s. Expect peaks of about 50 to 100/s in the first hour. PDFs are static objects, so they should be served from S3 through a CDN with short-lived signed URLs, not streamed through the service as the demo does. The status lookup should be cached in Redis.
- **What breaks first:** Postgres connections if every worker holds a pool of 10. Cap the pool per worker at 2 to 3.

## Result day (20 lakh lookups in the first hour, 9 lakh notifications in 30 min)

- 20 lakh/hour is about 560/s on average. Expect peaks of about 3,000/s in the first minutes.
- The plan (not built yet) is a **results read model**. On `marks.normalised` plus the publish decision, write one small JSON per candidate to object storage and serve it through the CDN. Keep a Redis copy for API lookups. Release happens by flipping a single `published_revision` key at the announced minute. Every edge serves the same revision, scoring services can be stopped, and nobody sees anything early, because the files are not readable before the flip.
- Measured: one Postgres-backed service gives ~280/s. A Redis GET plus JSON is typically 10 to 20k/s per core, and a CDN is effectively unlimited. So the read model, not more Postgres, is what makes result day work.
- **Notifications:** 9 lakh SMS at 100/s takes 2.5 hours, which already misses "within 30 minutes". Decision: send WhatsApp first to opted-in numbers (receipts arrive late but it is reliable), and SMS in parallel at the vendor cap. Anyone with no receipt after 20 minutes gets the other channel. A unique row per (candidate, notification, channel) prevents duplicates.

## How marks and money stay correct

- **Money:** one payment row per applicant (unique), the gateway order id is that row's id, and CAPTURED is final. Duplicate or late callbacks are recorded in `payment_events` and ignored. The reconciler covers lost callbacks. The gateway ledger simulator proves nobody was charged twice.
- **Marks:** scores are unique per (sheet, key version) and record the image hash. Normalisation is versioned and computed exactly once per set of keys. It is computed only when every shift's latest key has scored every scorable sheet, so last year's "2 shifts out of 3" cannot happen.

## Monitoring and alerts

| Signal | Source | Alert when |
|---|---|---|
| Dead letters | `alerts` stream, `dlq:*` length | any new entry |
| Queue lag | `XPENDING` count + stream length per group | admit-card bulk lag > 30 min of work; any urgent message older than 2 min |
| Outbox backlog | `SELECT count(*) WHERE published_at IS NULL` | > 10,000 or growing for 5 min |
| Invariants | `/admin/invariants` on each service, every minute | any `ok: false`, which pages someone |
| Payment drift | INITIATED payments older than 15 min | > 0.5% of the day's payments |
| Errors / latency | JSON logs with `traceId` | 5xx > 1%, p99 > 1 s |

Every log line carries `traceId`. One HTTP request's id follows into the outbox row, the stream message, the worker log line and any retry.

## Rough monthly cost (AWS Mumbai, on-demand, exam month)

| Item | Size | ~₹/month |
|---|---|---|
| Postgres (RDS) | db.m6g.large + 1 replica, 200 GB | 45,000 |
| Redis (ElastiCache) | cache.m6g.large | 15,000 |
| Containers | ~8 vCPU steady, bursts to 32 vCPU for card generation and result day | 35,000 |
| S3 + CloudFront | ~400 GB images + PDFs; ~2 TB transfer | 20,000 |
| SMS + WhatsApp | ~10 lakh SMS + ~9 lakh WhatsApp per notification round | Vendor-priced, usually the largest line |
| **Infrastructure total** | | **≈ ₹1.15 lakh** (outside exam months it scales down to about a third) |

The demo VM is ~₹2,000/month.
