# Architecture

```mermaid
flowchart LR
  C[Customer / Restaurant / Rider] --> API[Express API]
  API --> PG[(PostgreSQL)]
  API --> GEO[(Redis GEO + metadata)]
  API --> Q[BullMQ dispatch queue]
  Q --> W[Dispatch worker]
  W --> GEO
  W --> PG
  W --> PUB[Redis Pub/Sub]
  API --> PUB
  PUB --> SSE[SSE tracking stream]
  P[Mock payment provider] --> WH[Payment webhook]
  WH --> PG
  S[Support API] --> PG
  S --> GEO
```

## Modules
- `routes.ts`: HTTP contracts, role guards and request validation.
- `services/dispatch.ts`: queue producer, nearest rider offer and expiry behavior.
- `services/locations.ts`: Redis GEO ingestion, recency and nearest-rider search.
- `services/events.ts`: durable event log + Redis Pub/Sub.
- `worker.ts`: asynchronous BullMQ worker.
- `db/schema.sql`: actors, orders, idempotency, offers, payment events and event history.

## Data model

```mermaid
erDiagram
  ACTORS ||--o{ ORDERS : customer
  ACTORS ||--o{ ORDERS : restaurant
  ACTORS ||--o{ ORDERS : rider
  ORDERS ||--o{ DISPATCH_OFFERS : has
  ACTORS ||--o{ DISPATCH_OFFERS : receives
  ORDERS ||--o{ PAYMENT_EVENTS : paid_by
  ORDERS ||--o{ ORDER_EVENTS : emits
  ACTORS {
    uuid id PK
    text role
    int capacity
  }
  ORDERS {
    uuid id PK
    uuid customer_id FK
    uuid restaurant_id FK
    uuid rider_id FK
    text status
    numeric total
  }
  DISPATCH_OFFERS {
    uuid id PK
    uuid order_id FK
    uuid rider_id FK
    text status
    timestamptz expires_at
  }
```

## Key trade-offs
- PostgreSQL is the source of truth; Redis GEO is a fast, ephemeral spatial index.
- Queue-based dispatch keeps expensive candidate selection out of the order status request.
- SSE is simpler than WebSocket for one-way customer tracking.
- Payment webhook event IDs and timestamped HMAC signatures prevent replay and forgery.
- Order row locks protect one-order/one-rider assignment races. Capacity checks are repeated at offer and acceptance time; a production-scale implementation should additionally reserve rider capacity atomically across concurrent orders using a Redis Lua script or a PostgreSQL reservation row/constraint.
- ETA is currently a basic distance-independent estimate; production ETA should use road-network routing and traffic.
- Support answers are deterministic and grounded; delay labels are operational heuristics, not causal proof.
