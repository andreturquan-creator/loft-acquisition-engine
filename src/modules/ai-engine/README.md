# AI engine module

Deterministic lead-warmth scoring for loft-conversion contractors. The module grades an
enquiry on the three criteria that predict a viable loft project — property suitability,
timeline and budget — records every decision for audit, and exposes tenant-level
configuration and analytics.

## Public API

`src/modules/ai-engine/index.ts` exports:

- `createAiEngineModule(context, options)` / `AiEngineModule`
- `AiEngineModuleOptions`
- `AI_ENGINE_EVENT_TYPES`, `AiEngineEventType`, `LeadScoredEventPayload`,
  `ScoringConfigurationUpdatedEventPayload`

Aggregates, repositories, SQL, the scoring rubric internals and HTTP controllers stay
private.

The factory receives two public contracts from the composition root:

```ts
createAiEngineModule(context, {
  tenantVerification: tenantModule, // may this tenant act?
  leadLookup: discoveryModule, // public discovery LeadLookup facade
});
```

## Owns

- Schema: `ai_engine.*`
- Tables:
  - `ai_engine.scoring_configurations` — one versioned row per tenant with weights and
    thresholds. A tenant with no row uses version 0 defaults without a write.
  - `ai_engine.evaluations` — append-only scoring history. Re-scoring a lead creates a new
    row so the rubric version, criteria, score and rationale remain auditable.
- Durable handoff: `shared.outbox_events` rows written in the same transaction as the
  evaluation or configuration change.
- Analytics over aggregated `ai_engine.evaluations` rows.

`lead_id` is a logical reference to `discovery.leads`; there is no cross-schema foreign
key. `tenant_id` is mandatory on every table and every query.

## Scoring rubric

Each criterion is rated in `[0, 1]` and multiplied by a tenant-configurable weight. The
result is normalised to 0–100 and classified with configurable thresholds.

Default weights: property type 40, timeline 30, budget 30.

| Criterion     | Ratings (strongest → weakest)                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Property type | `detached` 1.0, `semi_detached` 0.9, `bungalow` 0.85, `terraced` 0.75, `flat` 0.2, `other` 0.4                              |
| Timeline      | `immediate` 1.0, `within_3_months` 0.9, `within_6_months` 0.7, `within_12_months` 0.4, `beyond_12_months` 0.15, `unknown` 0 |
| Budget        | `60k_plus` 1.0, `40k_60k` 0.8, `20k_40k` 0.5, `under_20k` 0.15, `unknown` 0                                                 |

Budget bands are derived from `budgetCents` (£20k / £40k / £60k boundaries). An unknown
timeline or budget contributes zero points and lowers the reported **confidence**, which is
the share of weighted evidence that was actually available. Default warmth thresholds are
hot ≥ 80, warm ≥ 60, cool ≥ 40; default qualification thresholds are qualified ≥ 70,
nurture ≥ 40.

The rubric is pure and deterministic: identical inputs and configuration always produce the
same score, breakdown and rationale, which makes decisions reproducible in tests and audits.
`DEEPSEEK_*` settings remain reserved for a future model-backed enrichment phase; this
version makes no external model calls.

## Boundaries

- May import: `src/shared/**`, `src/modules/tenant/index.ts` (verification only),
  `src/modules/discovery/index.ts` (lead lookup only), external packages.
- Must not import: another module's internals, `billing`/`outreach`, `src/bootstrap/**`,
  `src/infrastructure/**`, `src/config/**`.
- The lead directory port is local to the application layer; a single infrastructure adapter
  (`DiscoveryLeadDirectory`) wraps the discovery facade.
- All writes are tenant-scoped and reject unknown or inactive tenants before any table is
  touched.

## HTTP surface (mounted at `/api/v1/ai-engine`)

| Method | Path                                           | Purpose                                   |
| ------ | ---------------------------------------------- | ----------------------------------------- |
| `GET`  | `/status`                                      | Module-loaded probe                       |
| `POST` | `/tenants/:tenantId/evaluations`               | Score a lead                              |
| `GET`  | `/tenants/:tenantId/evaluations`               | List recent evaluations (`limit` 1–100)   |
| `GET`  | `/tenants/:tenantId/evaluations/:evaluationId` | Read one evaluation                       |
| `GET`  | `/tenants/:tenantId/analytics/leads`           | Lead-score analytics (`windowDays` 1–365) |
| `GET`  | `/tenants/:tenantId/scoring-configuration`     | Read effective configuration              |
| `PUT`  | `/tenants/:tenantId/scoring-configuration`     | Replace configuration with a new version  |

Score request:

```json
{
  "leadId": "optional UUID from discovery",
  "propertyType": "detached",
  "timeline": "within_3_months",
  "budgetCents": 4500000
}
```

`propertyType` is optional when `leadId` resolves to a lead that already has a usable
property type; an explicit request value wins. `timeline` is required. A score response
contains the evaluation, its weighted `breakdown`, `confidence`, `warmth`, `qualification`
and a deterministic `rationale`. The response is `201` for a new evaluation and `200` when
an `Idempotency-Key` replays an existing one.

Configuration update:

```json
{
  "expectedVersion": 0,
  "weights": { "propertyType": 50, "timeline": 25, "budget": 25 },
  "warmthThresholds": { "hot": 75, "warm": 55, "cool": 35 },
  "qualificationThresholds": { "qualified": 65, "nurture": 35 }
}
```

Updates use optimistic concurrency: a stale `expectedVersion` returns `409`
`SCORING_CONFIGURATION_CONFLICT`. Weights must sum to 100 and thresholds must be ordered.

Tenant ids in the path are not authorization. The platform auth layer must resolve the
caller's tenant and verify membership before these routes are public.

## Idempotency

An optional `Idempotency-Key` header (1–128 URL-safe characters) makes client retries safe.
The key is stored with a SHA-256 fingerprint of the resolved criteria. Replaying the same
key and payload returns the original evaluation; reusing the key with different criteria
returns `409` `IDEMPOTENCY_KEY_REUSED`. A partial unique index
`(tenant_id, idempotency_key)` makes the guarantee hold under concurrent requests.

## Integration events

Written to `shared.outbox_events`, not the in-process bus, so a relay can deliver them:

- `ai-engine.lead.scored` — evaluation id, lead id, score, confidence, warmth,
  qualification, property type, timeline, budget band, configuration version and timestamp.
- `ai-engine.scoring_configuration.updated` — tenant id, version, weights and thresholds.

Payloads contain no contact details or other PII.

## Internal layout

- `domain/` — rubric, scoring configuration, assessment aggregate and domain errors
- `application/` — command/query handlers, service, view DTOs, ports and tenant guard
- `infrastructure/` — PostgreSQL repository, outbox writes, discovery lead-directory adapter
- `interface/http/` — Zod-validated routes, serialization and error propagation
