# Milestone 1 — Implementation Plan

**Date:** 2026-11-08
**Scope:** `loft-acquisition-engine` (Express/TypeScript API) and `apps/web` (Next.js dashboard).
**Objective:** turn the existing Facebook-only acquisition pipeline into a multi-tenant managed
acquisition platform for UK loft-conversion specialists.

---

## 1. What already exists (do not rebuild)

Verified by reading the source and running the suites.

| Capability                                                                        | State                          | Evidence                                   |
| --------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------ |
| Modular monolith + composition root                                               | Complete                       | `src/app.ts`, `src/bootstrap/modules.ts`   |
| Tenant organizations, users, memberships                                          | Complete (no provisioning API) | `tenant.*`, `tenant.module.ts`             |
| OIDC/HMAC auth, membership check, RBAC                                            | Complete                       | `interface/http/middleware/{auth,rbac}.ts` |
| Facebook ad accounts, campaign metric cache                                       | Complete                       | `discovery.*`, `0009`                      |
| Facebook leadgen webhook → idempotent lead insert                                 | Complete                       | `discovery-service.ts`                     |
| Deterministic, explainable lead scoring                                           | Complete                       | `ai-engine`, `0010`                        |
| Outreach cadences, suppression, dispatch                                          | Complete                       | `outreach`, `0011`                         |
| Durable outbox + consumer receipts                                                | Complete                       | `shared.outbox_events`, `0012`             |
| Next.js dashboard (command center, leads, discovery, outreach, billing, settings) | Complete                       | `apps/web/src`                             |
| Session/OIDC, API proxy, React Query layer                                        | Complete                       | `apps/web/src/lib`                         |
| Migrations, architecture tests, CI                                                | Complete                       | `migrations/`, `tests/architecture`        |

Baseline measured on 2026-11-08: `typecheck` clean, **195 unit + 56 integration tests passing**.

## 2. What is missing (Milestone 1 gaps)

| #   | Directive item                 | Gap                                                                                  |
| --- | ------------------------------ | ------------------------------------------------------------------------------------ |
| 1   | Multi-tenant client management | No way to create an org **and** its first owner login; no platform-admin tenant list |
| 2   | Homeowner lead capture API     | Only the Facebook webhook; no public website/paid-search intake                      |
| 3   | Lead DB + validation           | No loft-specific fields (loft type, timeline, budget, bedrooms, suitability)         |
| 4   | Source + campaign attribution  | `campaign_id` is free text from Facebook; no first-class campaign or UTM capture     |
| 5   | Qualification                  | Scoring exists but website leads cannot reach it                                     |
| 6   | CRM pipeline + status          | Lead status is read-only over HTTP; no stage model or history                        |
| 7   | Appointments                   | Not modelled                                                                         |
| 8   | Quotations + deals             | Not modelled                                                                         |
| 9   | Acquisition dashboard          | No funnel/CPA/revenue endpoint; command center only shows raw lists                  |
| —   | Audit logs                     | No cross-module audit trail                                                          |
| —   | Consent + retention            | No consent evidence, retention date or erase control                                 |
| —   | Tenant isolation tests         | Facebook path is covered; intake/CRM paths are not                                   |

## 3. Design decisions

1. **One PostgreSQL database, one schema per context.** New `crm` schema; extend `discovery`,
   `tenant`, `shared`. No cross-schema foreign keys — logical references only, matching the
   existing rule.
2. **New `crm` bounded context** owns pipeline stage, **appointments**, **quotations** and
   **deals**. It reads leads only through the discovery public facade and verifies tenants only
   through the tenant public facade. No business logic is duplicated: discovery remains the
   single owner of a lead.
3. **Lead lifecycle vs commercial pipeline.** `discovery.leads.status` stays the
   outreach-facing lead state machine. `crm.lead_pipelines.stage` is the commercial journey
   (`new → contacted → qualified → appointment_booked → quoted → won/lost`). The CRM board reads
   the latter, so a lead can be qualified without becoming a deal.
4. **Intake is public but tenant-addressed.** `POST /api/v1/discovery/public/leads` resolves the
   tenant by slug and the campaign by an unguessable `public_key`. It is added to the gateway's
   public-route allowlist, gets its own rate limit, a honeypot and strict Zod validation. Consent
   is required and its evidence (timestamp, version, source, hashed IP) is stored.
5. **Qualification stays asynchronous.** Intake writes the lead and a `discovery.lead.captured`
   outbox row in one transaction. The ai-engine consumer grades it with the existing rubric, so
   scoring cannot slow or fail the homeowner's submission.
6. **Audit is a shared port, injected by the composition root.** Modules never import
   infrastructure. `shared.audit_log` is append-only.
7. **Platform administration is a role, not a second app.** Add `platform_admin` to the role
   vocabulary. Only it holds `tenant:create`/`tenant:list`; owners keep workspace management.
8. **Frontend consumes the same proxy contract.** New typed endpoint modules, no direct database
   access, no duplicated scoring rules.

## 4. Schema changes

### 4.1 `0015_crm.sql`

- `crm.lead_pipelines` — one row per (tenant, lead): stage, denormalised source/campaign/captured
  time for attribution reporting, timestamps.
- `crm.lead_stage_events` — append-only transition history (audit + funnel timing).
- `crm.appointments` — kind, status, scheduled_for, duration, location, notes, actor.
- `crm.quotations` — reference (unique per tenant), amount, currency, status, valid_until,
  issued/accepted/declined timestamps.
- `crm.deals` — one per lead, optional quotation, value, status, won/lost timestamps, loss reason.
- Tenant-scoped indexes on every table; CHECK constraints for every enum.

### 4.2 `0016_discovery_intake.sql`

- `discovery.campaigns` — tenant-owned attribution campaign with unguessable `public_key`,
  channel, UTM defaults, status.
- `discovery.leads` additions — `campaign_key`, `loft_type`, `timeline`, `budget_cents`,
  `bedrooms`, `suitability`, consent evidence (`consent_given`, `consent_at`, `consent_version`,
  `marketing_opt_in`), UTM fields, `landing_page`, `referrer`, `ip_hash`,
  `retention_expires_at`.
- Indexes for campaign attribution and retention sweeps.

### 4.3 `0017_tenancy_platform_admin.sql`

- Allow `platform_admin` in `tenant.memberships.role`.
- `tenant.users` gets `last_seen_at` (nullable) — no schema break.

### 4.4 `0018_shared_audit.sql`

- `shared.audit_log` — append-only, tenant-scoped, indexed by tenant/time and action/time.

## 5. API surface (added)

| Method   | Path                                             | Auth                      | Purpose                                |
| -------- | ------------------------------------------------ | ------------------------- | -------------------------------------- |
| POST     | `/discovery/public/leads`                        | public + rate limit       | Homeowner enquiry                      |
| GET      | `/discovery/public/campaigns/:publicKey`         | public                    | Form bootstrap (tenant name, campaign) |
| POST     | `/discovery/tenants/:id/marketing-campaigns`     | `discovery:manage`        | Create attribution campaign            |
| GET      | `/discovery/tenants/:id/marketing-campaigns`     | `discovery:read`          | List campaigns                         |
| PATCH    | `/discovery/tenants/:id/leads/:leadId/retention` | `discovery:manage`        | Extend/erase retention                 |
| GET      | `/tenants`                                       | `tenant:list`             | Platform admin client list             |
| POST     | `/tenants`                                       | `tenant:create`           | Create client org + owner login        |
| POST     | `/tenants/:id/members`                           | `tenant:manage`           | Invite a teammate                      |
| GET      | `/crm/tenants/:id/pipeline`                      | `crm:read`                | Leads grouped by stage                 |
| PATCH    | `/crm/tenants/:id/leads/:leadId/stage`           | `crm:manage`              | Transition stage                       |
| GET/POST | `/crm/tenants/:id/appointments`                  | `crm:read` / `crm:manage` | Appointments                           |
| PATCH    | `/crm/tenants/:id/appointments/:appointmentId`   | `crm:manage`              | Reschedule/complete/cancel             |
| GET/POST | `/crm/tenants/:id/quotations`                    | `crm:read` / `crm:manage` | Quotations                             |
| PATCH    | `/crm/tenants/:id/quotations/:quotationId`       | `crm:manage`              | Send/accept/decline                    |
| GET/POST | `/crm/tenants/:id/deals`                         | `crm:read` / `crm:manage` | Deals                                  |
| PATCH    | `/crm/tenants/:id/deals/:dealId`                 | `crm:manage`              | Win/lose                               |
| GET      | `/crm/tenants/:id/dashboard`                     | `crm:read`                | Funnel, CPA, revenue attribution       |

## 6. Delivery order

1. Schema + shared kernel (roles, audit port).
2. Tenant provisioning and directory.
3. Discovery intake, campaigns, consent, enrichment, facades.
4. CRM module (domain → application → repository → routes).
5. Composition root, public allowlist, config.
6. Tests: unit (domain/rules) + integration (acceptance 1–12, isolation, errors).
7. Frontend: endpoint clients, CRM workspace, performance dashboard, admin clients, enquiry form.
8. Full verification and status documentation.

## 7. Acceptance-criteria traceability

| Criterion                             | Proof                                                                      |
| ------------------------------------- | -------------------------------------------------------------------------- |
| 1. Admin creates a client account     | integration: `POST /tenants` creates org + owner membership                |
| 2. Client securely accesses dashboard | existing OIDC/session + new RBAC tests on CRM routes                       |
| 3. Homeowner submits enquiry          | integration: public intake 201                                             |
| 4. Stored against correct tenant      | integration: row tenant_id == resolved slug tenant                         |
| 5. Source + campaign recorded         | integration: campaign key + UTM persisted                                  |
| 6. Explainable score                  | ai-engine consumer test: score + breakdown + rationale                     |
| 7. Lead in CRM                        | pipeline endpoint returns the lead with stage                              |
| 8. Client updates status              | stage transition test + invalid-transition 409                             |
| 9. Appointment recorded               | appointment create + pipeline auto-advance                                 |
| 10. Quotation + deal associated       | quotation accept → deal; deal won                                          |
| 11. Dashboard metrics                 | dashboard totals match seeded funnel                                       |
| 12. Tenant isolation                  | tenant B cannot read/mutate tenant A pipeline, appointments, quotes, deals |

## 8. Risks and controls

- **Breaking the Facebook path.** The Lead aggregate is extended additively; existing capture
  behaviour and payload tests must stay green.
- **Dual pipeline sources.** Stage lives only in `crm`; `discovery.leads.status` is untouched by
  CRM transitions.
- **Cross-tenant writes.** Every repository method takes `tenant_id` as the first predicate; the
  CRM service resolves lead ownership through the discovery facade before any write.
- **Public endpoint abuse.** Dedicated rate limiter, honeypot, body-size limit, strict schema,
  no PII echo, idempotency key support.
- **Architecture drift.** New cross-module edges (`crm→tenant`, `crm→discovery`) must be added to
  `.dependency-cruiser.cjs` and the architecture test in the same change.
