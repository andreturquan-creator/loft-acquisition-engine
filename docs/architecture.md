# Architecture

## 1. Goals and constraints

Loft Acquisition Engine is a modular monolith. It has one deployable, one PostgreSQL
database, one HTTP surface, and six bounded contexts. The architecture optimizes for:

1. **Strict context isolation.** A context can change its schema and internals without
   touching another context.
2. **Low operational complexity.** No distributed transactions, service mesh, or
   cross-service authentication in the first product phase.
3. **A clean extraction path.** If a context ever needs its own deployable, its boundaries
   already look like a service boundary.
4. **Safe failure.** Invalid configuration, failed module startup, and database loss produce
   deterministic, observable behavior.

The cost is deliberate: cross-context workflows are eventually consistent and use events or
local projections. They do not use synchronous module-to-module calls.

## 2. Context map

```mermaid
flowchart LR
  subgraph Edge
    Client[Client]
    API[Express / composition root]
  end

  subgraph Contexts
    Tenant[tenant]
    Billing[billing]
    Discovery[discovery]
    AI[ai-engine]
    Outreach[outreach]
  end

  Client --> API
  API --> Tenant
  API --> Billing
  API --> Discovery
  API --> AI
  API --> Outreach

  Tenant -. TenantCreated .-> Bus{{Event bus}}
  Billing -. SubscriptionChanged .-> Bus
  Discovery -. LeadCaptured .-> Bus
  AI -. LeadScored .-> Bus
  Bus -. LeadScored .-> Outreach
  Outreach -. contact lookup .-> Discovery
  Outreach -. MessageSent .-> Bus
```

### Responsibilities

| Context     | Aggregate examples                            | External systems             |
| ----------- | --------------------------------------------- | ---------------------------- |
| `tenant`    | Organization, User, Membership                | Identity provider (later)    |
| `billing`   | Customer, Subscription, Invoice, WebhookEvent | Stripe                       |
| `discovery` | AdAccountConnection, Lead, CampaignMetrics    | Facebook Graph/Marketing API |
| `ai-engine` | LeadAssessment, ScoringConfiguration          | None (deterministic rubric)  |
| `outreach`  | MessageTemplate, Sequence, OutboundMessage    | SendGrid, Twilio, WhatsApp   |
| `crm`       | LeadPipeline, Appointment, Quotation, Deal    | None                         |

### What each context may depend on

- Its own domain, application, infrastructure and interface layers.
- `src/shared/**` only.
- External libraries.
- Injected ports (`Database`, `EventBus`, `Logger`).
- Integration-specific configuration passed as an explicit factory argument by the
  composition root. Modules must not import `src/config/**` or read `process.env` directly.
- `billing`, `discovery`, `ai-engine`, `outreach` and `crm` may additionally depend on the public
  verification contract exported by `src/modules/tenant/index.ts`. `ai-engine` may depend on
  discovery's read-only `LeadLookup` projection, and `outreach` on discovery's
  `LeadContactLookup` projection, both exported by `src/modules/discovery/index.ts`. These are
  the only allowed synchronous module-to-module dependencies; they are wired in the
  composition root and enforced by dependency-cruiser.

Modules must not import `src/bootstrap/**`, `src/app.ts`, `src/infrastructure/**`,
`src/config/**`, or another module's internals. These rules are enforced by dependency-cruiser.

## 3. Composition root

`src/app.ts` and `src/bootstrap/` are the only places that know all modules. They:

1. Validate configuration.
2. Build infrastructure adapters (pool, logger, event bus).
3. Construct each enabled module with a `ModuleContext`.
4. Mount the module routers under the API prefix.
5. Register global middleware, health endpoints and error handling.

`src/bootstrap/modules.ts` contains a static registry. There is no filesystem scanning or
dynamic `require`: the dependency graph remains explicit and reviewable.

`ModuleManager` starts modules in canonical order. If a module start hook fails, it stops
already-started modules in reverse order and aborts startup. No partially initialized process
accepts traffic.

## 4. Request lifecycle

```mermaid
sequenceDiagram
  participant C as Client
  participant R as requestContext
  participant P as pino-http
  participant H as Helmet/CORS/rate limit
  participant A as Auth + RBAC
  participant M as Module router
  participant E as Error handler

  C->>R: HTTP request
  R->>R: validate or generate x-request-id
  R->>P: continue
  P->>H: log context
  H->>A: sanitized request
  A->>A: verify JWT, resolve tenant + membership role
  A->>M: authenticated principal
  M-->>A: response or error
  A-->>H: response or error
  H-->>P: status + duration
  P-->>C: response + x-request-id
  M-->>E: thrown error (if any)
  E-->>C: application/problem+json
```

- All errors are normalized to RFC 9457 problem documents. Unexpected 500s never leak
  stack traces or database messages.
- Request IDs are validated before being echoed. Invalid client values are replaced.
- `/health`, `/health/live` and `/health/ready` are excluded from request logging to avoid
  noise.
- Readiness is `503` when PostgreSQL is down or a module reports `down`; module `degraded`
  still returns `200` and is visible in the payload.

## 5. Data architecture

One database, one schema per context:

```
tenant.*      billing.*      discovery.*      ai_engine.*      outreach.*
                              shared.* (platform)
```

Rules:

- A context's repositories may only read/write its own schema.
- No cross-schema foreign keys. Aggregate IDs from other contexts are stored as UUIDs and
  treated as eventual references.
- A cross-context read is a local projection updated from events, not a join or synchronous
  call.
- Every tenant-owned table has a mandatory `tenant_id`. Repositories must require tenant
  scope; do not add "optional" tenant filters.
- Migrations are platform-level release artifacts but are organized by owning context.
  Applied migrations are immutable and checksum-verified.

### Tenant isolation

The gateway resolves a trusted tenant context from a signed bearer token
(`src/interface/http/middleware/auth.ts`). The token's `tenant_id` and `sub` are authoritative;
a `:tenantId` route parameter is validated and must match, otherwise the request fails with
`TENANT_SCOPE_VIOLATION` before any use case runs. Roles are re-read from
`tenant.memberships`, so a demoted user loses access without waiting for token expiry.

Application-enforced scoping plus the mandatory `tenant_id` column remain the primary control.
The remaining defense-in-depth work is:

1. Keep `tenant_id` first in every tenant-scoped query predicate.
2. Keep composite indexes beginning with `tenant_id` for high-traffic read paths.
3. Add PostgreSQL Row-Level Security with a restricted application role and
   `SET LOCAL app.tenant_id` inside transactions.
4. Add table-level tests that prove cross-tenant reads return nothing under RLS.

Never accept a tenant ID from an untrusted header or body as authorization. Tenant selection
comes from the authenticated principal and verified membership.

## 6. Integration events

Modules publish facts; apart from the documented façade exceptions above, they do not call
each other. Event names use the past tense and are owned by the producing context. Examples:

- `tenant.organization.created`
- `billing.subscription.changed`
- `discovery.lead.captured`
- `ai-engine.lead.scored`
- `ai-engine.scoring_configuration.updated`
- `outreach.message.sent`
- `outreach.message.failed`
- `outreach.lead.enrolled`

The lead pipeline is already durable. Discovery writes `discovery.lead.captured` and the
ai-engine writes `ai-engine.lead.scored` in the same transaction as the business change.
Each consumer owns a receipt ledger in its own schema (`ai_engine.event_receipts`,
`outreach.event_receipts`) and claims work with `FOR UPDATE SKIP LOCKED`, so multiple instances
can drain the outbox without double-processing. Consumers never mutate
`shared.outbox_events.published_at`; that column belongs to the relay.

The `InMemoryEventBus` remains in-process scaffolding for events that do not yet have a durable
consumer. The full production path is:

1. Business write and outbox insert happen in one database transaction.
2. A consumer claims rows from `shared.outbox_events` with `FOR UPDATE SKIP LOCKED` and records
   a receipt in its own schema.
3. The relay publishes to external subscribers and marks `published_at`/`attempts`; internal
   consumers leave those columns alone.
4. Consumers are idempotent by event ID and by a business idempotency key.
5. Failures retry with exponential backoff; poison messages are completed as `invalid` or
   dead-lettered after the attempt budget.

This gives at-least-once delivery. Design every consumer for duplicate delivery.

## 7. Failure modes

| Failure                               | Behavior                                                            |
| ------------------------------------- | ------------------------------------------------------------------- |
| Missing required secret in production | Process refuses to start                                            |
| Invalid environment variable          | Process refuses to start with field-level errors                    |
| Module start throws                   | Started modules roll back, process exits                            |
| PostgreSQL unavailable at boot        | Process starts; readiness reports `down`                            |
| PostgreSQL lost after boot            | Readiness `503`; pool reconnects on demand                          |
| Shutdown signal                       | Drain HTTP, stop modules in reverse, close pool, bounded by timeout |
| Unhandled exception/rejection         | Fatal log, graceful shutdown, non-zero exit                         |
| Timeout during drain                  | Force-close connections and exit non-zero                           |

## 8. Security posture

Implemented in the shell:

- Helmet security headers.
- Configurable CORS allowlist; no wildcard default.
- Global API rate limit.
- 1 MB JSON limit by default.
- Parameterized SQL only (see `DatabaseExecutor`).
- Pino redaction for authorization, cookies, Stripe signatures and common secret fields.
- Non-root runtime container.
- No stack traces in responses.
- Production config validation for enabled integration secrets.
- Stripe webhook signature verification against the captured raw body, plus idempotent event
  claiming before side effects.
- Facebook lead webhook HMAC verification against the captured raw body, constant-time
  comparison, AES-256-GCM encryption of Page access tokens at rest, and `appsecret_proof` on
  outbound Graph calls.
- Outreach provider webhooks: Twilio HMAC-SHA1 over URL + sorted form parameters, SendGrid
  ECDSA over timestamp + raw body, WhatsApp HMAC-SHA256. Verification runs before any state
  change and a missing credential fails closed.
- Bearer-token authentication at the API gateway: OIDC JWKS verification (RS/PS/ES) or HMAC
  machine tokens, strict `iss`/`aud`/`exp`/`nbf`/`sub`/`tenant_id`/role validation, cached
  key rotation, and no acceptance of `alg: none` or key-type confusion.
- Tenant and user identity come from the signed token, never from a route parameter or header.
  Cross-tenant parameters are rejected with `403 TENANT_SCOPE_VIOLATION`.
- Role-based access control (`owner`, `admin`, `operator`) with a least-privilege matrix
  enforced on every tenant-scoped billing, discovery, ai-engine and outreach route.
- Membership verification against `tenant.memberships`, with a short cache and the persisted
  role taking precedence over the token claim. Disabled users fail closed.
- Production configuration refuses `AUTH_MODE=disabled` and `AUTH_REQUIRE_MEMBERSHIP=false`.

Still required before launch:

- CSRF strategy if cookie sessions are introduced.
- Audit logging and PII retention policy.
- Database RLS.
- Dependency and container scanning.
- Rate-limit storage shared across instances.

## 9. Testing strategy

- **Unit tests:** configuration, JWT/OIDC verification (RS256, ES256, JWKS rotation), the RBAC
  matrix, domain invariants, use cases with fake ports, and outreach
  dispatch/retry/webhook state machines.
- **Integration tests:** Express app with a stub database, module mounting, error handling,
  readiness, and HMAC-token authentication with real tenant membership checks.
- **End-to-end tests:** a disposable PostgreSQL database is migrated, then a signed Facebook
  lead travels through `discovery.lead.captured` → ai-engine scoring →
  `ai-engine.lead.scored` → outreach enrolment and dispatch. The suite asserts the speed-to-lead
  metric (<3s), outbox idempotency across redelivery, `FOR UPDATE SKIP LOCKED` claim exclusion,
  and recipient suppression before any provider call.
- **Migration tests:** every migration is applied to a disposable database and the six schemas,
  critical tables, columns, indexes, role domain and checksum ledger are verified. Static
  assertions keep 0011/0012 additive and reject destructive DDL.
- **Architecture tests:** dependency-cruiser rejects cross-module imports, upward
  dependencies from the shared kernel, and bypassing public module entry points.
- **Contract tests (next):** validate webhook payloads and event schemas at context
  boundaries.

## 10. Evolution path

The monolith should stay a monolith until a measurable force demands extraction. When it
does, a context already has:

- A private schema.
- An explicit public factory.
- Event-based integration.
- No compile-time dependency on another context.

Extraction then becomes a transport concern—move its router behind HTTP/queue adapters and
replace the composition-root wiring—not a domain rewrite.
