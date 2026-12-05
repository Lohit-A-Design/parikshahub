# ParikshaHub: solution document

## 1. What I chose to build first, and why

The brief says nobody finishes, and that correctness under failure is judged first. So I built the **core paths where last year's failures happened and where money or marks can go wrong**: fees, allocation, admit cards, sheet ingestion, scoring and key revision. Each one is backed by database constraints, not only code, and proven by scenarios run against the live system.

Not built (yet): objections and refunds, centre cancellation, result publication at the announced minute, notifications, department webhooks, attendance, merit list. These are listed honestly in §7 with how each would slot in.

## 2. Requirements I derived

| # | Requirement | Where it comes from |
|---|---|---|
| R1 | One gateway order per applicant; the order id is our payment id, so retries can never create a second charge | Finance, invariant 1 |
| R2 | Callbacks and status queries go through one rule; CAPTURED is final; SUCCESS beats FAILED | "callback and status query don't always agree" |
| R3 | A "pay" timeout is shown as *pending*, never as *failed*, so the candidate does not pay again | Last year's double charges |
| R4 | Allocation is a pure function of (centres, candidates); same input gives byte-identical output, proven by hash | Controller, invariant 3 |
| R5 | Accessibility needs are hard constraints; ground-floor candidates are placed before others | Controller |
| R6 | Seat numbers are bounded by capacity in the database (CHECK), so overfill is impossible, not just unlikely | Invariant 2 |
| R7 | Admit cards are versioned; at most one live card per candidate (partial unique index); old versions stay as INVALID and their QR says so | Invariant 8, old photos last year |
| R8 | A reissued card goes on an urgent queue drained before the bulk queue | Scenario 5 |
| R9 | Uploads are per sheet, idempotent by sheet id + SHA-256; a hub can ask what has arrived and send only the rest | Scanning agency |
| R10 | One score per (sheet, key version), recording the image hash it read | Invariants 4, 5 |
| R11 | Keys and normalisation are versioned rows; a revised key never overwrites the old one | Invariant 5, last year's key mix-up |
| R12 | Normalisation runs only when the latest key of **every** shift has scored **every** scorable sheet | Last year: revised key applied to 2 shifts of 3 |
| R13 | A candidate can see, per question, why marks changed between versions | Helpdesk |
| R14 | Time can be set, so deadlines and the reconciler can be tested without waiting | Architecture section |

## 3. Conflicts and open questions, and what I decided

| Conflict / gap | Decision |
|---|---|
| "Allocate by application time" vs "accessibility needs must be met" | Accessibility candidates are placed first (in their own application-time order) on ground-floor seats. Everyone else follows in application-time order. A fair first-come rule cannot be allowed to fill the ground floor before those who need it. |
| No seat in any of the 3 preferred districts | Reported as unallocated for a human decision. Never silently placed in a district the candidate did not choose. |
| Where inside a district? | The centre/shift with the most free seats (ties by centre id, shift). Spreads load, and stays deterministic. |
| Scribes | Recorded and printed on the admit card. Scribe seating is assumed to be a separate room arranged by the centre, so it uses no candidate seat. *(Question for the board.)* |
| Gateway says FAILED, later SUCCESS | Money was taken, so SUCCESS wins. FAILED never overrides CAPTURED. |
| Fee waiver eligibility | Assumed verified upstream (e.g. against the caste/income certificate database); the platform trusts the flag. |
| Dropped question and negative marks | Dropped question gives +1 to everyone, whatever they marked, including blank. Their earlier −0.25 disappears. |
| Shift standard deviation 0 | Everyone in that shift gets the overall mean (formula would divide by zero). |
| Unreadable sheets vs "scoring must not wait" | Unreadable sheets go to REVIEW and do **not** block scoring or provisional normalisation. They **must** block final publication (invariant 6), because a published result must never be wrong. |
| "Exactly once" vs real networks | Delivery is at-least-once everywhere. Effects are made exactly-once with an inbox table per consumer, unique keys and conditional updates. |

## 4. Architecture

```
                 ┌──────────── HTTP (public, candidate, admin, hub) ────────────┐
  web (nginx) ──►│ applications svc     allocation svc            scoring svc   │◄── scanning hub (simulator)
                 │  applicants,          candidates (from events),  batches, sheets,
                 │  payments,            centres, allocation runs,  keys, scores,
                 │  reconciler           admit cards, QR verify     normalisation
                 └────┬───────────────────────┬─────────────────────────┬───────┘
                      │ outbox                │ outbox                  │ outbox
                      ▼                       ▼                         ▼
          ┌───────────────────────── Redis Streams (AOF) ───────────────────────────┐
          │ ev:applicant.confirmed  ev:applicant.photo_updated  ev:allocation.completed │
          │ ev:admitcard.issued  ev:answerkey.published  ev:marks.normalised            │
          │ job:allocation  job:admitcards:urgent  job:admitcards:bulk  job:scoring     │
          │ retry:<group>  delayed:<group>  dlq:<group>  alerts                         │
          └──────┬──────────────────────┬─────────────────────────┬───────────────────┘
                 ▼                      ▼                         ▼
        allocation-worker      admit-card-worker ×N        scoring-worker ×N
                 │                      │                         │
           Postgres (one schema per service)        S3 (SeaweedFS): sheets/, admit-cards/
```

- **Three services**, each owning one Postgres schema (`applications`, `allocation`, `scoring`). No service queries another's schema. The allocation service learns about applicants only from `applicant.confirmed` events.
- **Three worker kinds**, each consuming its own queue, each scalable on its own (`--scale`).
- **Simulators** are a separate process that only talks HTTP, like the real outside world would.

## 5. Decision records

**ADR-1: Redis Streams as the broker.**
Redis is already required. Streams give consumer groups (fan-out per service, competing consumers per worker kind), persistence (AOF), replay from 0 for a new consumer group, and crash recovery: unacked messages stay pending and are claimed by another worker after a visibility timeout.
What I had to add myself is about 150 lines in `src/shared/bus.ts`: delayed retry with exponential back-off, a dead-letter stream, and priority by reading streams in order.
Rejected options:
- **RabbitMQ:** native priorities and DLX, but one more moving part, and no replay.
- **Kafka:** far heavier than this scale needs.
- **BullMQ:** a job queue, not pub/sub events.

The risk is that Redis memory bounds the backlog. Handling that is covered in operations.md.

**ADR-2: Transactional outbox + inbox.**
Every state change and the message it announces are written in one Postgres transaction. A relay copies them to Redis. A crash between the two cannot lose or invent a message, only send it twice. Every consumer writes the message id to `processed_messages` in the same transaction as its effect, so the second copy does nothing. Jobs go through the outbox too.

**ADR-3: Invariants live in the database.**
- Overfill is blocked by `CHECK (seat_no BETWEEN 1 AND capacity)` plus `UNIQUE (run, centre, shift, seat)`.
- One live card per candidate: partial unique index.
- One fee per applicant: `UNIQUE (applicant_id)` on payments.
- One score per sheet and key: primary key.

Code bugs then turn into failed transactions (retried, then dead-lettered and alerted) instead of wrong data.

**ADR-4: Allocation as one transaction over a pure function.**
9 lakh candidates fit in memory. The run reads its inputs, computes, inserts all seats and marks itself DONE in one transaction. A crash leaves nothing behind, and the job is retried. `request_id` is unique, so a duplicated job message is ignored.

**ADR-5: Admit cards: idempotent per card, queued in chunks.**
- "Generate" creates PENDING rows and queues chunks of 200 ids. It re-queues *every* PENDING card, so running it again also repairs any gap.
- A worker writes the PDF to a fixed object key per card version, then flips PENDING→READY with a conditional update.
- Killing a worker mid-chunk only means the chunk is redelivered, and finished cards are skipped.

**ADR-6: Simulated OMR.**
A sheet "image" is a JSON read-out of the bubbles, plus a machine-readable flag. Real OMR is out of scope. Everything around it is real: storage, hashing, idempotent upload, review queue, corrupt-file handling.

**ADR-8: SeaweedFS for object storage.** Any S3-compatible store works because the code only uses the S3 API. MinIO was the first choice, but it stopped publishing Docker images, so the compose file uses SeaweedFS. Swapping it is a one-line endpoint change.

**ADR-7: One container image, ROLE picks the process.**
This gives one Dockerfile and one dependency set, and every process is started, killed and scaled independently in compose.

## 6. Scenario status

All "Yes" rows are run by `npm run scenario -- all`, which then checks every invariant endpoint.

| # | Scenario | Status | Proof |
|---|---|---|---|
| 1 | Gateway timeout, duplicate and late callbacks | **Pass** | Runner 1. Also covers a fully lost callback reconciled by status query using the settable clock. Property test over 2,000 random report sequences. |
| 2 | Allocation, no overfill, accessibility, rerun identical | **Pass** | Runner 2 (20k by default, `--n` for more). Property test: 300 random centre/candidate sets, any input order. |
| 3 | Centre cancels | Not built | Design in §7 |
| 4 | Admit cards, worker killed halfway | **Pass** | Runner 4 (a worker exits a third of the way in) |
| 5 | Photo update, card jumps the queue | **Pass** | Runner 5 |
| 6 | Downloads during generation | Partial | Status endpoint shows PENDING and roughly how many cards are ahead. Not load-tested. |
| 7 | Broken and resumed upload; duplicate batch | **Pass** | Runner 7 |
| 8 | Unreadable sheets to review queue | **Pass** (queueing) | Runner 10. The human review screen is not built. |
| 9 | Objections and refunds | Not built | |
| 10 | Revised key: re-score, re-normalise, explain | **Pass** | Runner 10 |
| 11 | Scoring worker crash during re-score | **Pass** | Runner 11 |
| 12 | Publish at the minute; lookups survive scoring down | Not built | Design in §7 |
| 13 | SMS drops, fallback, no duplicates | Not built | Simulators exist |
| 14 | Corrected revision after publication | Not built | |
| 15 | Late attendance | Not built | |
| 16 | Corrupt sheet does not block, someone told | **Pass** | Runner 10 (CORRUPT status + `alerts` stream + DLQ) |
| 17 | Event shape changes | Partial | Upcaster for `applicant.confirmed` v1→v2, unit-tested. The producer already emits v2. |
| 18 | Rebuild merit list | Not built | |

Invariants checked live: 1, 2, 3, 4, 5, 6 (normalisation completeness), and 8. Invariant 10 is enforced in every candidate endpoint (`canSee`). The QR check shows no name or photo.

## 7. Known gaps, bugs and limitations, and how I would close them

- **Result publication (invariant 6, scenario 12).** A `results` read-model service would consume `marks.normalised`. It would build an immutable "revision N" snapshot keyed by roll number, written to Redis plus a static file per candidate in object storage. A `publish_at` time would be checked with the settable clock. Lookups would never touch the scoring service, so scoring can be down. The current `/candidates/:id/marks` is an internal provisional view, not the public result.
- **Notifications (9, 13).** An outbox-fed notification worker would keep a `(candidate, notification, channel)` unique row before sending. It would use a token bucket at 100/s for SMS. Candidates without a delivery receipt after T minutes would fall back to WhatsApp, deduplicated by the same unique key.
- **Centre cancellation (3).** Mark the centre inactive. Re-run allocation in *repair mode*: keep every existing seat fixed, place only the displaced candidates. The existing card-replacement path then invalidates and reissues only their cards.
- **Allocation reruns after cards exist** reissue cards for anyone whose seat changed. With identical input nothing changes. A full rerun on changed input would move people, so repair mode (above) is the safe operation.
- **Admit card status lookups** read Postgres directly. A Redis read model is needed for the 9-lakh-downloads window (see operations.md).
- **Reconciler** checks every INITIATED payment every ~30s, with no back-off ceiling. It needs an expiry rule agreed with the gateway.
- Demo auth uses HMAC tokens. Production would use OTP/SSO, a separate DB user per service schema, and rate limits on login.

## 8. Where I used AI and how I checked it

I used an AI assistant (Claude) to write most of the code and these documents, working from my reading of the brief. How I checked it:

- Every scenario above was run end to end against the running system (all processes up, Postgres and Redis), not just unit tests. I watched a worker get killed and the run finish with no gaps.
- The invariants are database constraints I can point to in `src/db/migrations/0000_init.sql`.
- Property tests generate thousands of random inputs for allocation and payments.
- I read through every file, and I can explain the outbox/inbox, the retry/DLQ logic in `bus.ts`, the allocation rules and the normalisation formula.
