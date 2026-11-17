# Loft Acquisition Engine

A modular monolith for a B2B SaaS product that helps loft-conversion contractors acquire
homeowner clients. One deployable, one PostgreSQL database, and six bounded contexts with
hard compile-time boundaries.

**Stack:** Node.js 24 · TypeScript · Express 5 · PostgreSQL 17 · pnpm

---

## Why this shape

| Concern              | Decision                                                                           |
| -------------------- | ---------------------------------------------------------------------------------- |
| Deployment           | Single stateless Node process, horizontally scalable behind a load balancer        |
| Domain boundaries    | `tenant`, `billing`, `discovery`, `ai-engine`, `outreach`, `crm`                   |
| Module communication | Events/projections, plus tenant/discovery façades for verification and lead lookup |
| Data ownership       | One PostgreSQL schema per context, no cross-schema foreign keys                    |
| Composition          | A small composition root in `src/bootstrap/` wires adapters into module factories  |
| Configuration        | Zod-validated, fail-fast, production-aware                                         |
| Operations           | Liveness/readiness, structured logs, graceful drain, migration safety              |

The rules are executable, not just conventions: `pnpm test:architecture` fails the build if
one context imports another.

```mermaid
flowchart TD
  Client[Web / API clients] --> HTTP[Express composition root]
  HTTP --> Tenant[tenant]
  HTTP --> Billing[billing]
  HTTP --> Discovery[discovery]
  HTTP --> AI[ai-engine]
  HTTP --> Outreach[outreach]

  Tenant -. events .-> Bus[(Event bus / outbox)]
  Billing -. events .-> Bus
  Discovery -. events .-> Bus
  AI -. events .-> Bus
  Outreach -. events .-> Bus

  Tenant --> TenantDB[(tenant.*)]
  Billing --> BillingDB[(billing.*)]
  Discovery --> DiscoveryDB[(discovery.*)]
  AI --> AIDB[(ai_engine.*)]
  Outreach --> OutreachDB[(outreach.*)]
```

## Quick start

Requirements: Node.js 22.13+ or 24+ (24 recommended), pnpm 11, Docker (optional, for
PostgreSQL).

```bash
cp .env.example .env          # PowerShell: Copy-Item .env.example .env
docker compose up -d postgres
pnpm install
pnpm db:migrate
pnpm dev
```

The default `.env.example` database URL matches `docker-compose.yml`:

```text
postgresql://postgres:postgres@localhost:5432/loft_acquisition
```

Verify:

```bash
curl http://localhost:3000/health/live
curl http://localhost:3000/health/ready
curl http://localhost:3000/api/v1
```

`STRIPE_SECRET_KEY`, the Stripe webhook/checkout settings and the Facebook app credentials may
be empty in development. In production, startup fails closed when billing or discovery is
enabled and the required secrets (including `FACEBOOK_TOKEN_ENCRYPTION_KEY`) are absent. The
deterministic ai-engine needs no model key; `DEEPSEEK_*` settings are reserved for a future
enrichment phase.

## Endpoints in this baseline

| Method   | Path                                                            | Purpose                                        |
| -------- | --------------------------------------------------------------- | ---------------------------------------------- |
| `GET`    | `/health`                                                       | Aggregate health; `503` when down              |
| `GET`    | `/health/live`                                                  | Process liveness; no dependencies              |
| `GET`    | `/health/ready`                                                 | PostgreSQL + module readiness; `503` when down |
| `GET`    | `/api/v1`                                                       | Service metadata and enabled module list       |
| `GET`    | `/api/v1/{tenant,billing,discovery,ai-engine,outreach}/status`  | Module-loaded probes                           |
| `POST`   | `/api/v1/tenants`                                               | Provision a tenant (`name`, `slug`)            |
| `GET`    | `/api/v1/tenants/{tenantId}`                                    | Read a tenant summary                          |
| `PATCH`  | `/api/v1/tenants/{tenantId}`                                    | Rename a tenant                                |
| `GET`    | `/api/v1/tenants/{tenantId}/verification`                       | Verify whether a tenant may act                |
| `POST`   | `/api/v1/tenants/{tenantId}/suspend`                            | Suspend an active tenant                       |
| `POST`   | `/api/v1/tenants/{tenantId}/close`                              | Close a tenant permanently                     |
| `GET`    | `/api/v1/billing/plans`                                         | Server-owned plan catalogue                    |
| `GET`    | `/api/v1/billing/tenants/{tenantId}`                            | Tenant subscription and entitlement summary    |
| `GET`    | `/api/v1/billing/tenants/{tenantId}/entitlement`                | Read-only entitlement decision                 |
| `GET`    | `/api/v1/billing/tenants/{tenantId}/invoices`                   | Invoice history (`?limit=1..100`)              |
| `POST`   | `/api/v1/billing/tenants/{tenantId}/checkout`                   | Start Stripe Checkout for a plan               |
| `POST`   | `/api/v1/billing/webhook`                                       | Stripe webhook (signature verified)            |
| `GET`    | `/api/v1/discovery/webhook/facebook`                            | Facebook subscription challenge handshake      |
| `POST`   | `/api/v1/discovery/webhook/facebook`                            | Facebook leadgen webhook (HMAC verified)       |
| `GET`    | `/api/v1/discovery/tenants/{tenantId}/ad-accounts`              | List connected Facebook ad accounts            |
| `POST`   | `/api/v1/discovery/tenants/{tenantId}/ad-accounts`              | Connect a Facebook ad account via OAuth code   |
| `DELETE` | `/api/v1/discovery/tenants/{tenantId}/ad-accounts/{actId}`      | Revoke an ad account connection                |
| `POST`   | `/api/v1/discovery/tenants/{tenantId}/campaigns/sync`           | Refresh campaign budgets and metrics           |
| `GET`    | `/api/v1/discovery/tenants/{tenantId}/campaigns`                | Read cached campaign performance               |
| `PATCH`  | `/api/v1/discovery/tenants/{tenantId}/campaigns/{id}/budget`    | Update a campaign daily budget                 |
| `GET`    | `/api/v1/discovery/tenants/{tenantId}/leads`                    | List ingested leads                            |
| `POST`   | `/api/v1/ai-engine/tenants/{tenantId}/evaluations`              | Score a lead's warmth                          |
| `GET`    | `/api/v1/ai-engine/tenants/{tenantId}/evaluations`              | List recent scoring evaluations                |
| `GET`    | `/api/v1/ai-engine/tenants/{tenantId}/evaluations/{id}`         | Read one scoring evaluation                    |
| `GET`    | `/api/v1/ai-engine/tenants/{tenantId}/analytics/leads`          | Lead-score analytics (`?windowDays=1..365`)    |
| `GET`    | `/api/v1/ai-engine/tenants/{tenantId}/scoring-configuration`    | Read effective scoring settings                |
| `PUT`    | `/api/v1/ai-engine/tenants/{tenantId}/scoring-configuration`    | Replace scoring settings (versioned)           |
| `POST`   | `/api/v1/outreach/tenants/{tenantId}/templates`                 | Create a message template                      |
| `GET`    | `/api/v1/outreach/tenants/{tenantId}/templates`                 | List templates                                 |
| `GET`    | `/api/v1/outreach/tenants/{tenantId}/templates/{id}`            | Read one template                              |
| `PUT`    | `/api/v1/outreach/tenants/{tenantId}/templates/{id}`            | Replace template content (versioned)           |
| `DELETE` | `/api/v1/outreach/tenants/{tenantId}/templates/{id}`            | Archive a template                             |
| `POST`   | `/api/v1/outreach/tenants/{tenantId}/sequences`                 | Create an outreach cadence                     |
| `GET`    | `/api/v1/outreach/tenants/{tenantId}/sequences`                 | List cadences                                  |
| `GET`    | `/api/v1/outreach/tenants/{tenantId}/sequences/{id}`            | Read one cadence                               |
| `POST`   | `/api/v1/outreach/tenants/{tenantId}/sequences/{id}/status`     | Activate / pause / archive a cadence           |
| `POST`   | `/api/v1/outreach/tenants/{tenantId}/leads/{leadId}/follow-ups` | Manual follow-up (`Idempotency-Key`)           |
| `GET`    | `/api/v1/outreach/tenants/{tenantId}/messages`                  | Outreach history                               |
| `GET`    | `/api/v1/outreach/tenants/{tenantId}/messages/{id}`             | Read one message                               |
| `POST`   | `/api/v1/outreach/tenants/{tenantId}/dispatch`                  | Tenant-scoped dispatch tick                    |
| `GET`    | `/api/v1/outreach/webhooks/{provider}`                          | Provider subscription challenge                |
| `POST`   | `/api/v1/outreach/webhooks/{provider}`                          | Delivery receipt / inbound opt-out             |

The tenant context is the reference vertical slice: domain aggregate, application service,
PostgreSQL repository and HTTP adapter. Billing, discovery and ai-engine follow the same
shape. Billing and discovery consume only the tenant verification façade; ai-engine consumes
tenant verification plus discovery's narrow `LeadLookup` façade and never reads
`discovery.leads` directly. Discovery additionally receives Facebook settings from the
composition root and is the reference implementation of a signed inbound webhook plus a
transactional outbox write.

The ai-engine is a deterministic, auditable lead-warmth scorer: property suitability,
timeline and budget are weighted with tenant-configurable rules, and every evaluation is
stored with its breakdown, confidence and rationale. It also consumes
`discovery.lead.captured`, so a signed Facebook lead is graded without an operator in the
loop. Outreach then consumes `ai-engine.lead.scored` from the shared outbox, enrols the lead in
the best matching cadence and dispatches the first touch immediately, then tracks delivery
through signed provider webhooks.

Both consumers claim with `FOR UPDATE SKIP LOCKED` and keep their own receipt ledger, so a
redelivered event is idempotent and multiple instances can drain the outbox concurrently. The
ai-engine capture consumer and the outreach scheduler poll at one second by default
(`OUTREACH_DISPATCH_INTERVAL_MS=1000`), which keeps the asynchronous capture → score → first
touch path inside the three-second speed-to-lead budget.

### Authentication, tenant resolution and RBAC

Every `/api/v1` request is authenticated once at the gateway
(`src/interface/http/middleware/auth.ts`). The middleware verifies a bearer JWT and derives the
tenant and user from its signed claims:

- **OIDC mode** verifies RS/PS/ES signatures against a cached JWKS document, including `kid`
  rotation, `iss`, `aud`, `exp`, `nbf`, `sub`, `tenant_id` and role validation. It never accepts
  `alg: none` or an algorithm/key-type mismatch.
- **HMAC mode** verifies HS256 machine tokens with a timing-safe comparison.
- **Disabled mode** synthesises a development principal and is rejected by configuration
  validation when `NODE_ENV=production`.

The token's `tenant_id` is authoritative. A `:tenantId` route parameter is still validated and
must equal it; a mismatch fails with `403 TENANT_SCOPE_VIOLATION` before any use case runs, so a
client can never widen its scope by editing a URL. Token roles are cross-checked against
`tenant.memberships` (cached briefly) and the persisted role wins, so a demotion takes effect
without waiting for the token to expire.

| Role       | Intended use               | Notable permissions                                                           |
| ---------- | -------------------------- | ----------------------------------------------------------------------------- |
| `owner`    | Account owner              | Everything, including tenant creation, suspension and closure                 |
| `admin`    | Runs the account           | Billing, discovery, scoring configuration and outreach; cannot close a tenant |
| `operator` | Day-to-day lead operations | Discovery reads/manage, AI reads, outreach read/manage/dispatch; no billing   |

Provider webhooks (`/billing/webhook`, `/discovery/webhook/facebook`,
`/outreach/webhooks/:provider`) and module `/status` probes stay public; webhooks authenticate
with their own signatures over the captured raw body. Never accept a tenant id from a header or
body as authorization.

## Module ownership

| Module      | Owns                                                                    | Schema        | Public entry point               |
| ----------- | ----------------------------------------------------------------------- | ------------- | -------------------------------- |
| `tenant`    | Organizations, users, memberships, roles, tenant lifecycle              | `tenant.*`    | `src/modules/tenant/index.ts`    |
| `billing`   | Plans, subscriptions, invoices, Stripe mapping, webhook idempotency     | `billing.*`   | `src/modules/billing/index.ts`   |
| `discovery` | Facebook ad accounts, campaign cache, lead intake                       | `discovery.*` | `src/modules/discovery/index.ts` |
| `ai-engine` | Deterministic lead scoring, scoring configuration, evaluations          | `ai_engine.*` | `src/modules/ai-engine/index.ts` |
| `outreach`  | Templates, cadences, dispatch, delivery state, opt-out suppression      | `outreach.*`  | `src/modules/outreach/index.ts`  |
| `crm`       | Pipeline stages, appointments, quotations, deals, acquisition reporting | `crm.*`       | `src/modules/crm/index.ts`       |

Each module is private except for its `index.ts` factory. The composition root imports only
those entry points. See [docs/module-boundaries.md](docs/module-boundaries.md).

## Repository layout

```text
loft-acquisition-engine/
├── .github/workflows/ci.yml
├── docs/
│   ├── architecture.md
│   ├── module-boundaries.md
│   └── adr/0001-modular-monolith.md
├── migrations/
│   ├── 0001_platform.sql
│   ├── 0002_tenancy.sql
│   ├── 0003_billing.sql
│   ├── 0004_discovery.sql
│   ├── 0005_ai_engine.sql
│   ├── 0006_outreach.sql
│   ├── 0007_shared_outbox.sql
│   ├── 0008_billing_invoices.sql
│   ├── 0009_discovery_leads.sql
│   ├── 0010_ai_engine_scoring.sql
│   ├── 0011_outreach_delivery.sql
│   ├── 0012_shared_outbox_consumer.sql
│   ├── 0013_tenancy_operator_role.sql
│   └── 0014_ai_engine_inbound_events.sql
├── scripts/
│   └── migrate.ts
├── src/
│   ├── app.ts                    # Express assembly and health/readiness
│   ├── index.ts                  # Process entry point and graceful shutdown
│   ├── bootstrap/
│   │   ├── module-manager.ts     # Safe lifecycle + health aggregation
│   │   └── modules.ts            # Static composition registry
│   ├── config/
│   │   ├── constants.ts
│   │   └── env.ts                # Zod-validated configuration
│   ├── infrastructure/
│   │   ├── database/postgres-database.ts
│   │   ├── events/in-memory-event-bus.ts
│   │   ├── http/{error-handler,not-found,problem-details,request-context}.ts
│   │   └── logging/logger.ts
│   ├── interface/http/middleware/
│   │   ├── auth.ts                # JWT/OIDC verification + tenant principal
│   │   └── rbac.ts                # Route-level permission gates
│   ├── modules/
│   │   ├── tenant/
│   │   │   ├── application/
│   │   │   ├── domain/
│   │   │   ├── infrastructure/
│   │   │   ├── interface/http/
│   │   │   ├── index.ts
│   │   │   ├── README.md
│   │   │   └── tenant.module.ts
│   │   ├── billing/...
│   │   ├── discovery/...
│   │   ├── ai-engine/...
│   │   └── outreach/...
│   ├── shared/
│   │   ├── contracts/{app-module,module-name}.ts
│   │   ├── domain/app-error.ts
│   │   ├── ports/{database,event-bus,logger}.ts
│   │   └── index.ts
│   └── types/express.d.ts
├── tests/
│   ├── integration/
│   │   ├── ai-engine.integration.test.ts
│   │   ├── app.test.ts
│   │   ├── auth-rbac.integration.test.ts
│   │   ├── e2e-lead-pipeline.integration.test.ts
│   │   ├── migrations.integration.test.ts
│   │   ├── modules.integration.test.ts
│   │   └── outreach.integration.test.ts
│   ├── helpers/
│   │   ├── outreach-fakes.ts
│   │   └── postgres-test-database.ts
│   └── unit/
│       ├── ai-engine.test.ts
│       ├── auth.test.ts
│       ├── billing.test.ts
│       ├── config-env.test.ts
│       ├── discovery.test.ts
│       ├── idempotency.test.ts
│       ├── module-manager.test.ts
│       ├── outreach-application.test.ts
│       ├── outreach-domain.test.ts
│       └── tenant.test.ts
├── .dependency-cruiser.cjs
├── .dockerignore
├── .editorconfig
├── .env.example
├── .gitattributes
├── .gitignore
├── .nvmrc
├── .prettierignore
├── .prettierrc.json
├── Dockerfile
├── docker-compose.yml
├── eslint.config.mjs
├── package.json
├── pnpm-lock.yaml
├── pnpm-workspace.yaml
├── tsconfig.build.json
├── tsconfig.json
└── vitest.config.ts
```

## Commands

| Command                  | What it does                            |
| ------------------------ | --------------------------------------- |
| `pnpm dev`               | Start with watch mode                   |
| `pnpm build`             | Compile to `dist/`                      |
| `pnpm start`             | Run the compiled server                 |
| `pnpm typecheck`         | Strict TypeScript check                 |
| `pnpm lint`              | ESLint with type-aware rules            |
| `pnpm test`              | Unit and integration tests              |
| `pnpm test:integration`  | Integration tests only                  |
| `pnpm test:architecture` | Fail on cross-module imports            |
| `pnpm check`             | Typecheck + lint + architecture + tests |
| `pnpm db:migrate`        | Apply forward-only SQL migrations       |
| `pnpm db:status`         | Show applied and pending migrations     |

On a PgBouncer-fronted Postgres such as Neon, point `DATABASE_URL` at the pooled endpoint for the
application and `DATABASE_URL_UNPOOLED` at the direct endpoint. `pnpm db:migrate` prefers
`DATABASE_URL_UNPOOLED` and refuses a `-pooler` host, because the runner holds a session-level
advisory lock and DDL cannot be trusted to survive transaction pooling.

The end-to-end and migration suites create an isolated database, apply every migration and
exercise the real outbox. They run when `E2E_DATABASE_URL` (or `DATABASE_URL`) points at a
PostgreSQL role that may create databases, and skip cleanly otherwise. CI provides one through
the PostgreSQL service; locally:

```bash
E2E_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres pnpm test
```

## Production notes

- **Authentication fails closed.** Production rejects `AUTH_MODE=disabled` and requires
  `AUTH_ISSUER`, `AUTH_AUDIENCE` and an HTTPS `AUTH_JWKS_URI` for OIDC, or a 32+ character
  `AUTH_HMAC_SECRET` for machine tokens. `AUTH_REQUIRE_MEMBERSHIP` must be true, so a valid
  token alone is not enough: the user must still hold a role in the tenant.
- **Configuration fails closed.** Production requires Stripe and Facebook secrets,
  `STRIPE_CHECKOUT_SUCCESS_URL`/`STRIPE_CHECKOUT_CANCEL_URL` and
  `FACEBOOK_TOKEN_ENCRYPTION_KEY` when those modules are enabled. When outreach is enabled,
  production also requires credentials for every enabled channel (`SENDGRID_*` for email,
  `TWILIO_*` for SMS, `WHATSAPP_*` for WhatsApp) plus the SendGrid webhook verification key.
  The deterministic ai-engine does not require a DeepSeek key; those settings are reserved for
  a future model-backed enrichment phase.
- **Migrations are forward-only** and checksummed in `public.schema_migrations`. Applied
  migration files must never be edited or deleted. Run migrations as a separate release step.
- **Graceful shutdown** drains HTTP connections, stops modules in reverse order, then closes
  the pool. `SHUTDOWN_TIMEOUT_MS` bounds the whole sequence.
- **Request safety:** Helmet, optional CORS allowlist, API rate limiting, body-size limits,
  request-id propagation, RFC 9457 problem responses, and redacted secrets in logs.
- **Distributed deployments:** the current rate limiter and event bus are in-process. Use a
  shared rate-limit store and the transactional outbox relay before running multiple
  instances with strict limits or asynchronous side effects.
- **Container:** multi-stage build, production-only dependencies, non-root user, healthcheck.
- **Outbox relay is still required for outbound consumption.** Outreach already writes and
  consumes durable `shared.outbox_events` rows (its own consumer never touches
  `published_at`), but other contexts and external subscribers need a relay worker before
  they can rely on events as their only integration path. See
  [docs/architecture.md](docs/architecture.md).

## Baseline scope

This repository contains the production-grade platform shell plus the `tenant`, `billing`,
`discovery`, `ai-engine`, `outreach` and `crm` vertical slices. The following are deliberately left
for the next increments:

- Tenant invitations, user provisioning and self-service membership management
- Stripe billing portal, proration policy, and dunning communications
- DeepSeek-backed narrative enrichment (the deterministic rubric is the scoring source of truth)
- Discovery prospect sourcing beyond Facebook Lead Ads (ICP search, additional providers)
- Durable outbox relay process (outreach consumes the shared outbox but no relay publishes it)
- Background worker process for scheduling outside the web process

Add these inside their owning module. Billing may call the tenant module's verification façade;
every other cross-context interaction must go through events or a local projection.
