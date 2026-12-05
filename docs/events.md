# Events and queues

Broker: **Redis Streams** (append-only, AOF persistence). See solution.md ADR-1.

## Envelope (every message)

```json
{
  "id": "uuid",                 // message id, used for de-duplication (inbox)
  "type": "applicant.confirmed",
  "v": 2,                       // schema version of data
  "occurredAt": "ISO-8601",
  "traceId": "uuid",            // same id as the HTTP request that caused it
  "attempt": 0,                 // set on retries
  "data": { }
}
```

Stored as one field `env` (JSON) per stream entry.

## Delivery rules (all streams)

- **Produced** only through the transactional outbox of the owning service (`<schema>.outbox`), so state and messages never disagree. A crash may cause a duplicate send, never a lost or phantom message.
- **At-least-once.** An entry is XACKed only after the handler succeeds.
- **De-duplication.** Event consumers record `message id` in `<schema>.processed_messages` in the same transaction as their effect. Job handlers are idempotent by design (unique keys, conditional updates).
- **Crashed consumer.** Its pending entries are claimed by another consumer of the same group after the visibility timeout (20s for card and scoring jobs, 10 min for allocation, 30s otherwise).
- **Retry.** On handler error, the entry goes into the `delayed:<group>` sorted set with back-off `500ms × 2^attempt` (max 60s). It is then moved atomically (Lua) to `retry:<group>`, which only that group reads, so other services never see the retry.
- **Dead letter.** After 5 attempts, or 5 deliveries without an ack (a poison message that kills the worker), the entry goes to `dlq:<group>`. An alert is written to the `alerts` stream and logged at error level.
- **Out of order.** Consumers only move state forward (e.g. `photo_version` only increases; payment CAPTURED is final).
- **Versions.** Consumers upcast older versions to the newest before handling (`src/domain/events.ts`). Producers move to a new version only after all consumers can read it (expand, then contract).

## Events

| Stream | Type / version | Producer | Consumers (group) | Data |
|---|---|---|---|---|
| `ev:applicant.confirmed` | `applicant.confirmed` v2 (v1 upcast) | applications | allocation (`allocation-svc`) | `applicantId, name, districts[3], accessibility{groundFloor, scribe}, appliedAt, photoVersion` |
| `ev:applicant.photo_updated` | v1 | applications | allocation (`allocation-svc`) | `applicantId, photoVersion` |
| `ev:allocation.completed` | v1 | allocation-worker | none yet (notifications, departments) | `runId, resultHash, allocated, unallocated` |
| `ev:admitcard.issued` | v1 | admit-card-worker | none yet (notifications) | `cardId, applicantId, version, centreId, shift` |
| `ev:answerkey.published` | v1 | scoring | none yet (results, public site) | `keyId, shift, version, stage, note` |
| `ev:marks.normalised` | v1 | scoring / scoring-worker | none yet (results read model) | `normalisationId, keyIds{shift: keyId}, candidates` |

`applicant.confirmed` v1 (legacy) had `districtPrefs, needsGroundFloor, needsScribe` flat. The upcaster maps it to v2.

## Work queues

| Stream | Message | Producer | Consumer group | Notes |
|---|---|---|---|---|
| `job:allocation` | `allocation.run {requestId}` | allocation service | `allocation-worker` | One run per `requestId` (unique). The whole run is one DB transaction. |
| `job:admitcards:urgent` | `admitcards.generate {cardIds[]}` | allocation service (photo update) | `admit-card-worker` | Always read before bulk |
| `job:admitcards:bulk` | `admitcards.generate {cardIds[≤200]}` | allocation service (generate) | `admit-card-worker` | Per card: PENDING→READY once |
| `job:scoring` | `scoring.score {keyId, sheetIds[≤200]}` | scoring service (batch complete, key published) | `scoring-worker` | One score per (sheet, key). Corrupt → CORRUPT + alert; unreadable → REVIEW |

## How a department verifies a notification (designed, not built)

Each department gets a shared secret. Every webhook body is signed with `HMAC-SHA256(secret, body)` in `x-parikshahub-signature`, with a `x-parikshahub-event-id` header. The department de-duplicates by event id. Deliveries are retried with back-off for up to 72 hours; the event stays in the outbox until acknowledged. The payment gateway callback in this repo uses the same signing scheme (see `/payments/callback`).
