# Milestone 1 — Delivery Status

**Date:** 2026-11-08
**Repositories:** `loft-acquisition-engine` (API) + `apps/web` (Next.js dashboard)
**Verdict:** Milestone 1 is functionally complete and verified end-to-end. All 12 acceptance
criteria have an automated test and a live-stack walkthrough.

---

## 1. Verification summary

| Gate                        | Command                  | Result                                                          |
| --------------------------- | ------------------------ | --------------------------------------------------------------- |
| TypeScript (API)            | `pnpm typecheck`         | pass                                                            |
| ESLint (API)                | `pnpm lint`              | pass, 0 warnings                                                |
| Prettier (API)              | `pnpm format:check`      | pass                                                            |
| Architecture boundaries     | `pnpm test:architecture` | pass, 17 rules, 0 violations                                    |
| Unit + integration (API)    | `pnpm test`              | **314 tests / 21 files pass**                                   |
| TypeScript (web)            | `npx tsc --noEmit`       | pass                                                            |
| Production build (web)      | `npx next build`         | pass, 21 routes                                                 |
| Live database migrations    | `pnpm db:status`         | 0015–0018 applied                                               |
| Live end-to-end walkthrough | ports 3100/4100          | public enquiry → score → CRM → survey → quote → won → dashboard |

Baseline before this milestone was **251 tests**. The milestone adds **63 tests**, including a
12-test acceptance journey in `tests/integration/milestone-1.integration.test.ts`.

### Live walkthrough (actual output)

- `POST /api/enquiries` through the web proxy returned **201** with a lead reference.
- The lead was stored against the slug-resolved tenant with consent, retention date and a hashed
  IP; the ai-engine consumer scored it **87 / hot / qualified** asynchronously.
- The CRM pipeline returned the lead with source `website`, dormer, 4 bedrooms, £52,000 budget.
- Stage `qualified` → appointment (auto-advanced to `survey booked`) → quotation → accepted →
  deal auto-created → **won at £51,000**.
- `/dashboard/performance` rendered the won revenue and funnel; `/dashboard/crm`,
  `/dashboard/clients` rendered **200**.
- `shared.audit_log` recorded every step (`discovery.lead.captured`,
  `crm.lead.stage_changed`, `crm.appointment.created`, `crm.quotation.*`, `crm.deal.updated`).

---

## 2. Acceptance criteria

| #   | Criterion                                 | Evidence                                                                                                                                                                                                                 |
| --- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Administrator can create a client account | `POST /api/v1/tenants` creates org + owner user + owner membership atomically (`tenant-service.ts`, `postgres-tenant-repository.ts`). Test: "lets a platform administrator provision a client account that can sign in". |
| 2   | Client securely accesses the dashboard    | HMAC/OIDC session + membership check; new owner token reads its own workspace. Platform-only `tenant:list` is denied to owners.                                                                                          |
| 3   | Homeowner submits a test enquiry          | `POST /api/v1/discovery/public/leads` (public), plus `/enquire` + `/api/enquiries` proxy. Test: "creates a marketing campaign and captures a consented homeowner enquiry".                                               |
| 4   | Stored against the correct tenant         | Tenant resolved from the marketing slug; DB assertion `tenant_id = TENANT_A`.                                                                                                                                            |
| 5   | Source and campaign recorded              | `source=website`, `campaign_key=autumn-dormers`, UTM/landing page persisted.                                                                                                                                             |
| 6   | Explainable score                         | ai-engine consumer writes score, confidence, warmth, qualification and a three-part breakdown; test asserts the breakdown keys.                                                                                          |
| 7   | Lead appears in the client CRM            | `GET /api/v1/crm/tenants/:id/pipeline` returns the lead in `new` with attribution.                                                                                                                                       |
| 8   | Client updates lead status                | `PATCH /crm/tenants/:id/leads/:leadId/stage`; invalid transition returns **409 `INVALID_STAGE_TRANSITION`**.                                                                                                             |
| 9   | Appointment recorded                      | `POST /crm/tenants/:id/appointments`; pipeline auto-advances to `appointment_booked`; completion tested.                                                                                                                 |
| 10  | Quotation and deal associated             | `POST /crm/.../quotations`, send → accept auto-creates the deal with the quote value.                                                                                                                                    |
| 11  | Dashboard reflects pipeline metrics       | `GET /crm/tenants/:id/dashboard`; test asserts leads, qualified, appointments, accepted quotes, won value, funnel and campaign attribution.                                                                              |
| 12  | Tenants cannot access each other's data   | Cross-tenant URL → **403 `TENANT_SCOPE_VIOLATION`**; same-tenant-scope but foreign id → **404**; tenant B board is empty.                                                                                                |

---

## 3. What was added

### API (`loft-acquisition-engine`)

**New bounded context: `crm`** (`src/modules/crm/`)

- Domain: `LeadPipeline` (stage machine + terminal states), `Appointment`, `Quotation`, `Deal`.
- Application: `DefaultCrmService` — pipeline projection, stage transitions with history,
  appointments, quotations, deals, and the acquisition dashboard.
- Infrastructure: `PostgresCrmRepository` (tenant-first on every statement).
- HTTP: `/crm` routes, `crm:read` / `crm:manage`.

**Discovery extensions**

- Public homeowner intake: `POST /discovery/public/leads` (consent, honeypot, 10/min limiter,
  idempotency key, IP hash, retention date).
- White-label client view: `GET /discovery/public/clients/:slug`.
- First-party campaign attribution: `discovery.campaigns` + `/marketing-campaigns` routes.
- Loft-specific lead fields: loft type, timeline, budget, bedrooms, suitability,
  consent evidence, UTM/landing page, retention/redaction.
- Erasure: `DELETE /discovery/tenants/:id/leads/:leadId`.
- Retention purge: `POST /discovery/tenants/:id/leads/retention/purge`.
- CRM facade (`CrmLeadDirectory`) and campaign-spend projection.

**Tenant extensions**

- `POST /tenants` can provision a client account + first owner in one transaction.
- `GET /tenants` (platform admin only), `POST /tenants/:id/members`.
- `TenantDirectory` slug resolution for the public funnel.
- New `platform_admin` role; `tenant:create`/`tenant:list` are platform-only.

**Platform**

- `shared.audit_log` + `AuditLogger` port + `PostgresAuditLogger`; every commercial mutation is
  audited. `pnpm db:audit` prints an operational report.
- `crm` module registered in the composition root, config validation, architecture rules and
  dependency-cruiser boundaries.
- Migrations `0015`–`0018` (CRM, intake/consent, platform admin, audit).

### Web (`apps/web`)

- `/dashboard/crm` — live pipeline board with stage changes, lead detail, survey booking,
  quotation lifecycle and deal win/loss.
- `/dashboard/performance` — funnel, CPL/CPA, revenue by source and campaign.
- `/dashboard/clients` — platform client book + create-client form.
- `/enquire` — public homeowner enquiry funnel (excluded from the session middleware).
- `/api/enquiries` — server-side proxy that injects the tenant slug and forwards idempotency/IP.
- Typed API clients for CRM, tenant provisioning and marketing campaigns; permission matrix,
  role labels and navigation updated for `platform_admin` and CRM.

---

## 4. How to run the milestone locally

```powershell
# API
cd loft-acquisition-engine
Copy-Item .env.example .env      # then set DATABASE_URL and AUTH_MODE=disabled
pnpm install
pnpm db:migrate
pnpm db:seed:dev
pnpm dev                          # http://localhost:3000

# Web
cd ../apps/web
Copy-Item .env.example .env.local
pnpm install
pnpm dev                          # http://localhost:4000
```

Sign in with the development identity (`/login`), open **CRM pipeline**, and use
`/enquire?campaign=<public-key>` for the homeowner funnel. Create a campaign first via
`POST /api/v1/discovery/tenants/:id/marketing-campaigns` (or the CRM page's API).

---

## 5. Deliberately outstanding

These are **not** part of Milestone 1 and were not started; they are the next tranche.

| Area               | Outstanding work                                                                     | Why it is safe to defer                                                                   |
| ------------------ | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Identity           | End-to-end OIDC against a real IdP; platform-admin bootstrap                         | HMAC + membership is fully tested; OIDC code paths existed and are unchanged              |
| Billing            | Live Stripe contract tests                                                           | Billing was already complete; not in this milestone's acceptance                          |
| Messaging          | Live SendGrid/Twilio/WhatsApp contract tests                                         | Outreach already worked and is unchanged                                                  |
| Retention          | Scheduled retention worker (endpoint exists)                                         | Manual/ops purge is implemented; scheduling is deployment policy                          |
| Suitability        | Surveyor assessment UI/workflow                                                      | `suitability` is captured and stored; assessment is a later feature                       |
| Geography          | Service-area matching and postcode coverage rules                                    | Postcodes are captured and validated; matching rules are a product decision               |
| Team               | Invite UI for additional members                                                     | `POST /members` API is implemented and audited                                            |
| Reporting          | Cohort/attribution windows beyond 365 days, exports                                  | Basic dashboard is delivered                                                              |
| Hardening          | Distributed rate-limit store, outbox relay for CRM events                            | In-memory bus/limiter is adequate for one process; documented risk                        |
| Repository hygiene | `apps/web` is not a git repository; the engine has no commits; root `.git` is hollow | Pre-existing condition documented in `REPO_RECOVERY_PLAN.md`; no destructive action taken |

---

## 6. Known risks

1. **In-memory event bus.** CRM events are published in-process; nothing consumes them yet. This is
   intentional (the durable outbox is used only where cross-context delivery matters: lead capture
   and outreach).
2. **Rate limiting.** The public intake limiter and the gateway limiter are process-local. A
   multi-instance deployment needs a shared store (Redis) or an edge limiter.
3. **Campaign spend attribution.** Provider spend is joined to first-party campaigns by external
   campaign id. A client that never records the external id will see spend on the provider-only
   row rather than the marketing campaign. Source-level totals remain correct.
4. **Redaction is irreversible.** The erasure and retention endpoints null direct identifiers by
   design; there is no undo. This matches the data-protection requirement.
5. **Public form configuration.** `PUBLIC_INTAKE_TENANT_SLUG` is deployment configuration. A
   multi-client marketing site would need one deployment (or host→tenant routing) per client.
