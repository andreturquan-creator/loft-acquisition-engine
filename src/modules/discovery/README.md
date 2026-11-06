# Discovery module

Marketing-channel integration hub for loft-conversion contractors. It connects
Facebook ad accounts, caches campaign performance, applies ad budgets and ingests
Facebook Lead Ads webhooks.

## Public API

`src/modules/discovery/index.ts` exports:

- `createDiscoveryModule(context, options)` / `DiscoveryModule`
- `DiscoveryModuleOptions`, `FacebookIntegrationOptions`
- `DISCOVERY_EVENT_TYPES` and `LeadCapturedEventPayload`
- `LeadStatus`, `LeadWarmth` (for typing event consumers)
- `LeadLookup`, `LeadLookupResult` (read-only lead projection for `ai-engine`)

Aggregates, repositories, SQL, the credential cipher and HTTP internals stay private.

## Public lead lookup

`DiscoveryModule` also implements the narrow `LeadLookup` contract so the ai-engine can
resolve a lead before grading it without reading `discovery.leads` directly. The projection
contains only `leadId`, `tenantId`, `status`, `propertyType` and `capturedAt` — never
contact details, raw payloads or credentials. The lookup is tenant-scoped and is wired by
the composition root; it is not an HTTP endpoint.

## Owns

- Schema: `discovery.*`
- Tables:
  - `ad_accounts` — one connected Facebook ad account per tenant, with the
    encrypted Page token and the Page id used to route lead webhooks.
  - `campaign_metrics` — cached campaign budget and performance projection.
  - `leads` — ingested enquiries with contact details, status and warmth.
- Durable handoff: one `shared.outbox_events` row per captured lead, written in
  the same transaction as the lead insert.

`discovery.runs` and `discovery.prospects` from migration `0004` remain reserved
for ICP-driven prospect sourcing; the lead intake path uses `discovery.leads`.

`tenant_id` is mandatory on every table and every tenant-scoped query. There are
no cross-schema foreign keys; `tenant_id` is a logical reference.

## Boundaries

- May import: `src/shared/**`, `src/modules/tenant/index.ts` (verification only),
  external packages.
- Must not import: any other module, tenant internals or tenant tables,
  `src/bootstrap/**`, `src/infrastructure/**`, `src/config/**`.
- Synchronous tenant verification is deliberate: a webhook or ad-account mutation
  must confirm the tenant may act before calling Facebook. It uses only the
  exported `TenantVerificationService`.
- The `LeadLookup` projection is export-only: it is implemented by this module and
  consumed by `ai-engine`; discovery itself never imports another module's internals.

## HTTP surface (mounted at `/api/v1/discovery`)

| Method   | Path                                                | Purpose                                    |
| -------- | --------------------------------------------------- | ------------------------------------------ |
| `GET`    | `/status`                                           | Module-loaded probe                        |
| `GET`    | `/webhook/facebook`                                 | Facebook subscription challenge handshake  |
| `POST`   | `/webhook/facebook`                                 | Signed leadgen webhook (HMAC verified)     |
| `GET`    | `/tenants/:tenantId/ad-accounts`                    | List connected ad accounts                 |
| `POST`   | `/tenants/:tenantId/ad-accounts`                    | Exchange OAuth code and connect an account |
| `DELETE` | `/tenants/:tenantId/ad-accounts/:externalAccountId` | Revoke a connection                        |
| `POST`   | `/tenants/:tenantId/campaigns/sync`                 | Refresh campaign budgets and metrics       |
| `GET`    | `/tenants/:tenantId/campaigns`                      | Read the cached campaign projection        |
| `PATCH`  | `/tenants/:tenantId/campaigns/:campaignId/budget`   | Update a campaign daily budget             |
| `GET`    | `/tenants/:tenantId/leads`                          | List ingested leads                        |

Tenant ids in the path are not authorization. The platform auth layer must
resolve the caller's tenant and verify membership before these routes are public.

## Security

- `x-hub-signature-256` (or legacy `x-hub-signature`) is verified against the
  captured raw body with `timingSafeEqual`; a missing or invalid header is a 400.
- OAuth codes are exchanged for long-lived tokens, which are encrypted with
  AES-256-GCM before persistence. The repository never sees plaintext.
- Outbound Graph calls carry `appsecret_proof` so a leaked token is harder to use.
- The webhook verify token is compared in constant time.
- The API never returns access tokens, ciphertext or raw provider payloads.
- Connect accepts an authorization code that the caller already obtained. The
  initiating layer must validate a per-session OAuth `state` before calling this
  endpoint; discovery deliberately does not mint or store OAuth state.

## Integration events

`discovery.lead.captured` is written to the shared outbox (not the in-process
bus) so grading and outreach can consume it once a relay ships. Payload:

```json
{
  "leadId": "…",
  "tenantId": "…",
  "source": "facebook",
  "externalLeadId": "…",
  "adAccountId": "…",
  "formId": "…",
  "campaignId": "…",
  "adId": "…",
  "fullName": "…",
  "email": "…",
  "phone": "…",
  "postcode": "…",
  "propertyType": "…",
  "message": "…",
  "status": "new",
  "warmth": "hot",
  "capturedAt": "2026-01-02T10:00:00.000Z"
}
```

Ad-account lifecycle, campaign sync and budget changes publish operational facts
on the in-process bus (`discovery.ad_account.connected`,
`discovery.ad_account.disconnected`, `discovery.campaigns.synced`,
`discovery.campaign.budget_updated`).

## Ingestion semantics

- A Page id resolves the tenant; an unknown Page or inactive tenant is ignored
  with HTTP 200 so Facebook stops retrying undeliverable leads.
- Duplicate `leadgen_id` deliveries are detected before the Graph call and again
  by the unique `(tenant_id, source, external_lead_id)` index. A duplicate never
  writes a second outbox event.
- A form without an email or phone is skipped as permanently invalid.
- Provider failures are retried: if every entry in a delivery fails the route
  returns 5xx; if only some fail it returns 502 as well, so Facebook redelivers
  the batch. Accepted entries are deduplicated, so the retry is safe.
- Archived leads are terminal; status changes follow the aggregate state machine.

## Internal layout

- `domain/` — Lead state machine, ad account credential lifecycle, campaign budgets
- `application/` — use cases and the Facebook/persistence/cipher ports
- `infrastructure/` — Graph adapter, Postgres repository, AES-GCM cipher
- `interface/http/` — routes and response serialization
