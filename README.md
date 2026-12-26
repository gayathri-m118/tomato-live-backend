# Tomato Live — Order Dispatch & Live Tracking Backend

A modular, single-deployable backend for the India AI Open Round 2 brief. It includes JWT role auth, order idempotency and state transitions, Redis GEO rider locations, BullMQ async dispatch, 30-second rider offers, SSE tracking, signed payment webhooks, and grounded support responses.

> This is a runnable backend starter, not a deployed service. You must deploy the API **and a continuously running worker**, configure managed PostgreSQL/Redis, run the tests, and verify the public live URL before submitting. Do not submit a placeholder URL.

## Stack
- Node.js 22 + TypeScript + Express
- PostgreSQL 16 (durable orders, offers, idempotency and payment events)
- Redis 7 (GEO location index, rider last-seen, Pub/Sub)
- BullMQ (async dispatch and offer-expiry jobs)
- JWT (HS256), Zod validation, SSE tracking

## Run locally

1. Install Node.js 22+, Docker Desktop and Git.
2. Copy `.env.example` to `.env`.
3. Start infrastructure:
   ```bash
   docker compose up -d postgres redis
   ```
4. Install dependencies and migrate:
   ```bash
   npm install
   npm run db:migrate
   ```
5. Start API and worker in separate terminals:
   ```bash
   npm run dev
   npm run worker
   ```
6. Health check: `http://localhost:4000/api/health`. API reference: `http://localhost:4000/docs`; OpenAPI file: `/openapi.yaml`.

## Environment variables

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `REDIS_URL` | Redis connection string |
| `JWT_SECRET` | Long random JWT signing secret |
| `WEBHOOK_SECRET` | Must be `whsec_aiopen_r2_test` for the evaluator |
| `ENABLE_EVAL_ACTORS` | Set `true` on evaluation deployment to enable test hook |
| `OFFER_TTL_SECONDS` | Rider offer timeout; default 30 |
| `DISPATCH_RADIUS_KM` | Search radius; default 5 |
| `LOCATION_STALE_SECONDS` | Rider offline threshold; default 60 |
| `CORS_ORIGIN` | Allowed browser origin |

## Test logins / evaluation actors

There are no hardcoded production credentials. Register users through `POST /api/auth/register`, then use the returned JWT as `Authorization: Bearer <token>`. For automated evaluation set `ENABLE_EVAL_ACTORS=true` and call:

```bash
curl -X POST http://localhost:4000/api/eval/actors \
  -H 'content-type: application/json' \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":13.0827,"lng":80.2707},"rider_capacity":2}'
```

The endpoint returns actor IDs and JWTs. It is intentionally disabled by default.

## Main API flow

1. Customer registers/logs in and creates an order with `Idempotency-Key`.
2. Mock payment provider sends a signed `payment.succeeded` webhook.
3. Restaurant moves the paid order `PLACED → ACCEPTED → READY`.
4. READY transition enqueues a BullMQ job. The HTTP request does not perform dispatch.
5. Worker queries recent rider positions using Redis GEO and creates one pending offer for the nearest rider with available capacity.
6. Rider polls `GET /api/riders/:id/offers` and accepts within 30 seconds. The accept transaction locks the offer and order, checks capacity and assignment, and expires competing offers.
7. Customer subscribes to `GET /api/orders/:id/track` for SSE status/location events.

### State machine
`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`

Cancellation is allowed from `PLACED`, `ACCEPTED`, or `READY`; not after pickup. Payment must be PAID before `ACCEPTED`.

### Payment signature

Raw body is preserved for signature verification. Header format:

`X-Signature: t=<unix-seconds>,v1=<hex-HMAC-SHA256>`

Signature input: `<t>.<raw-body>`. Five-minute timestamp tolerance and constant-time comparison are enforced. Payment event IDs are unique for replay/idempotency.

## Example payment webhook signer

```js
const crypto = require("node:crypto");
const raw = JSON.stringify({
  id: "payment-event-001",
  type: "payment.succeeded",
  data: { order_id: "ORDER_UUID", amount: 120 }
});
const t = Math.floor(Date.now() / 1000);
const v1 = crypto.createHmac("sha256", "whsec_aiopen_r2_test")
  .update(`${t}.${raw}`).digest("hex");
// POST raw as body with X-Signature: t=${t},v1=${v1}
```

## Dispatch and concurrency notes

- BullMQ queue separates READY HTTP handling from worker dispatch.
- PostgreSQL `SELECT ... FOR UPDATE` serializes assignment attempts for an order.
- Rider capacity is checked against assigned active orders plus live pending offers before issuing another offer.
- Accept locks the offer and order, re-checks expiry, assignment and rider load, and expires competing pending offers.
- An accept after expiry returns `409 OFFER_EXPIRED`; the expiry worker queues the next dispatch attempt.
- Rider pings update Redis GEO + a metadata hash; pings older than 60 seconds are filtered as offline.

**Production hardening to consider:** use a dedicated Redis Lua script or transactional reservation table for capacity reservations across different order locks, add a DB uniqueness constraint for one active assignment per order (already structurally protected by the single `orders.rider_id` field and row lock), add distributed rate limits, and run a concurrency test against the exact production topology.

## Live tracking

`GET /api/orders/:id/track` is Server-Sent Events. The connection immediately emits `snapshot`, then `order` events for status, rider offer/assignment and location updates. Client example:

```js
const events = new EventSource(`/api/orders/${orderId}/track`, {
  withCredentials: false
});
// Native EventSource cannot set Authorization headers.
// For browser production, use a short-lived signed stream URL or fetch-based SSE;
// evaluation can use an HTTP client with Bearer header.
```

For clients that need bearer headers, use `fetch()` and parse the `text/event-stream` response stream.

## AI support

`POST /api/support/ask` uses internal data tools (`get_order`, `get_rider_location`) to answer from PostgreSQL/Redis. It never fabricates an order state. Delay labels are heuristic classifications (`payment_pending`, `waiting_for_rider`, `rider_location_stale`, `long_status_gap`, `normal_processing`) and are explicitly presented as classifications rather than verified causes. This is deterministic tool-grounded support, not a generative LLM integration.

## Simulator

`npm run simulate` creates 100 riders, 200 customers and one restaurant through the evaluation hook, then sends 5-second rider location pings and creates 200 orders. It leaves the process running to continue location pings. It does not synthesize payment or READY transitions; those should be exercised by a test harness.

## Tests

```bash
npm test
npm run typecheck
npm run build
```

Current test coverage includes state-machine invariants. Add database-backed integration tests for parallel dispatch and payment replay before final submission.

## Deployment checklist

- Deploy PostgreSQL and Redis as managed services.
- Deploy the API container and the worker as separate always-on processes using the same environment.
- Run `npm run db:migrate` once before traffic.
- Set `WEBHOOK_SECRET=whsec_aiopen_r2_test` and `ENABLE_EVAL_ACTORS=true` on evaluation deployment.
- Keep API and worker online through 31 January.
- Check `/api/health`, `/docs`, auth, payment signatures, SSE, and concurrent offer acceptance from an incognito/public client.
- Never commit `.env`, secrets, production database URLs or real tokens.

## Feature status

| Requirement | Included | Notes |
|---|---|---|
| M1 Auth/roles/validation/errors | Yes | JWT + Zod |
| M2 State machine/idempotency | Yes | DB transaction + key hash |
| M3 Rider locations/offline | Yes | Redis GEO + 60s freshness |
| M4 Async dispatch/capacity | Yes | BullMQ + row locks + timed offers |
| M5 SSE tracking/ETA | Partial | SSE events; ETA is a simple estimate |
| M6 Signed payment webhook | Yes | HMAC, timestamp, replay-safe event ID |
| M7 AI support | Partial | Deterministic grounded tools and delay classifier |
| G1 Dispatch race tests | Partial | Add DB integration race suite |
| G2 200-order/100-rider simulator | Yes | Creates actors/orders and location pings |

## AI usage log

AI assistance was used to scaffold and review parts of this codebase. The project owner must run it, inspect every file, understand the transaction boundaries, verify behavior and accurately explain all code during the walkthrough. Do not claim unaided authorship if that is not accurate.
