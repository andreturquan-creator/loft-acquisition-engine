# Outreach module

Turns a scored lead into a conversation. The module owns message templates, multi-step
cadences, dispatch, delivery state, opt-out suppression and provider webhooks for loft
conversion contractors. Its north-star metric is **speed-to-lead**: a hot enquiry should hear
back in under a minute, reliably, without ever messaging at 03:00.

## Public API

`src/modules/outreach/index.ts` exports:

- `createOutreachModule(context, options)` / `OutreachModule`
- `OutreachModuleOptions`, `OutreachProviderOptions`, `OutreachDispatchOptions`,
  `OutreachQuietHoursOptions` and the per-provider option types
- `OUTREACH_EVENT_TYPES`, `OutreachEventType`, the outbound payload types,
  `LEAD_SCORED_EVENT_TYPE`, `INBOUND_EVENT_TYPES` and `LeadScoredEventPayloadSchema`

Aggregates, repositories, SQL, provider clients and HTTP controllers stay private.

```ts
createOutreachModule(context, {
  tenantVerification: tenantModule, // may this tenant act?
  leadContacts: discoveryModule, // public discovery contact façade
  providers: config.integrations.outreach, // channel credentials
  dispatch: config.integrations.outreach.dispatch,
  senderName: config.integrations.outreach.senderName,
  quietHours: config.integrations.outreach.quietHours,
  dailyLimit: config.integrations.outreach.dailyLimit,
});
```

## Owns

- Schema: `outreach.*`, plus atomic rows in the platform-owned `shared.outbox_events`.
- Tables:
  - `outreach.message_templates` — versioned copy per channel. Every content change bumps
    `version`; archived templates are immutable.
  - `outreach.sequences` / `outreach.sequence_steps` — cadence definition, eligibility
    trigger, daily allowance and quiet-hours window.
  - `outreach.sequence_enrollments` — one row per `(tenant, sequence, lead)`. The unique index
    makes a replayed scored-lead event harmless.
  - `outreach.messages` — the dispatch ledger: rendered content, recipient, attempts,
    lease, provider ids, failure details and delivery timestamps. The body is persisted at
    queue time so a later template edit cannot change what was promised.
  - `outreach.event_receipts` — consumer-side inbox with attempts, outcome and retry time.
  - `outreach.provider_events` — provider webhook deduplication.
  - `outreach.suppressions` — per-tenant, per-channel opt-outs.
- The legacy `outreach.campaigns` / `prospect_id` scaffold remains in the schema but is not on
  the automated path; `campaign_id` is nullable so a lead can be contacted without a campaign.

`lead_id`, `template_id` and `sequence_id` are logical UUID references. There are no
cross-schema foreign keys, and every table has a mandatory `tenant_id` used first in every
query.

## Channels

| Channel    | Recipient       | Subject  | Provider template | Quiet hours | Body ceiling |
| ---------- | --------------- | -------- | ----------------- | ----------- | ------------ |
| `email`    | RFC-style email | required | no                | no          | 20,000       |
| `sms`      | E.164           | no       | no                | yes         | 1,600        |
| `whatsapp` | E.164           | no       | required          | yes         | 1,024        |

Every rendered body gets the channel's opt-out notice appended once (UK PECR). Templates are
plain text, never HTML, so a lead-supplied value cannot become markup. Variable syntax is
`{{snakeCase}}`; a malformed placeholder is rejected when the template is written, and a
missing value is a 400 rather than a silently blank message.

## Cadence and dispatch lifecycle

```mermaid
stateDiagram-v2
  [*] --> queued: queue
  queued --> sent: provider accepted
  queued --> queued: retry / policy defer
  queued --> failed: permanent failure
  sent --> delivered: receipt
  sent --> failed: bounce / undelivered
  sent --> replied: inbound reply
  delivered --> replied: inbound reply
  failed --> replied: reply proves delivery
  failed --> [*]
  replied --> [*]
```

Delivery states are exactly `queued`, `sent`, `delivered`, `failed`, `replied`. A webhook that
cannot move the state machine (duplicate, stale or out of order) is acknowledged and recorded
as ignored; providers must not retry a decision we deliberately dropped.

Each tick runs three phases:

1. Consume inbound `ai-engine.lead.scored` events from the shared outbox.
2. Queue the next step of every due enrolment.
3. Dispatch every message that is due.

Ordering matters: a fresh lead's first touch is queued before dispatch runs, so one tick can
deliver an instant response.

## Speed-to-lead

When a scored lead matches an active cadence, `EnrollLeadHandler` renders step 1 and dispatches
it in the same pass that consumed the event. `outreach.message.sent` records
`speedToLeadMs` and `withinSpeedToLead`, which makes the 60-second target measurable rather
than aspirational.

Intrusive channels are held to the sequence's sending window (default 08:00–20:00
`Europe/London`); email may go out immediately. A quiet-hours deferral **refunds the lease
attempt**, so waiting overnight never consumes the retry budget.

## Idempotency and retries

- **Enrolment**: `UNIQUE (tenant_id, sequence_id, lead_id)`.
- **Message**: `UNIQUE (tenant_id, idempotency_key)`; sequence keys are
  `sequence:{enrollmentId}:{step}` and manual keys come from `Idempotency-Key`.
- **Manual replay**: reusing a key with different copy is a 409 `IDEMPOTENCY_KEY_REUSED`.
- **Dispatch claim**: `UPDATE … FOR UPDATE SKIP LOCKED` leases a message with `locked_until`
  and increments `attempts`. All later writes are guarded by `(status, attempts)`, so a
  webhook racing a dispatcher cannot regress state.
- **Retry policy**: exponential backoff from 30 s, capped at 1 h, bounded by `maxAttempts`
  (default 5). Retryable means timeout, 429 or 5xx; a rejected recipient or invalid content
  fails permanently instead of burning the budget.
- **Guarantee**: at-least-once. A provider timeout cannot be distinguished from a lost
  response, so a retry reuses the message id as the provider idempotency key. This is the
  strongest guarantee an HTTP provider offers and is documented rather than hidden.

## Outbox integration

Consumed (validated with Zod before any work):

- `ai-engine.lead.scored` — `evaluationId`, `tenantId`, `leadId`, score, warmth,
  qualification and the scoring facts. A malformed event, a tenant mismatch or a lead-less
  event is completed as `invalid`/`ignored` instead of retried forever. Transient failures
  retry with backoff up to `maxAttempts`.

Published atomically with the state change:

- `outreach.message.queued` / `.sent` / `.delivered` / `.failed` / `.replied`
- `outreach.lead.enrolled`
- `outreach.sequence.step_scheduled` / `.completed` / `.stopped`
- `outreach.recipient.suppressed`

Payloads carry identifiers, channel and delivery facts; the message body stays in
`outreach.messages` so a relay does not fan PII out to every subscriber.

Outreach never mutates `shared.outbox_events.published_at`; that column belongs to the relay.
It records its own receipt instead.

## Provider webhooks

| Provider | Endpoint                  | Verification                                                 |
| -------- | ------------------------- | ------------------------------------------------------------ |
| Twilio   | `POST /webhooks/twilio`   | `X-Twilio-Signature` HMAC-SHA1 over URL + sorted form params |
| SendGrid | `POST /webhooks/sendgrid` | ECDSA P-256 over timestamp + raw body, base64 SPKI key       |
| WhatsApp | `POST /webhooks/whatsapp` | `X-Hub-Signature-256` HMAC-SHA256 over the raw body          |
| WhatsApp | `GET /webhooks/whatsapp`  | Meta `hub.challenge` subscription handshake                  |

Verification runs before any state is touched. A missing credential, missing signature or
mismatch fails closed with 503/400. Twilio's form-encoded body is parsed with a route-scoped
`express.raw` middleware so the exact bytes are signed; JSON providers use the `rawBody`
captured by the application.

Inbound `STOP`/`UNSUBSCRIBE` keywords and SendGrid bounces/complaints are written to
`outreach.suppressions` and stop the lead's cadence. A suppressed recipient is failed locally
with `RECIPIENT_SUPPRESSED` without calling the provider.

## HTTP surface (mounted at `/api/v1/outreach`)

| Method   | Path                                              | Purpose                                  |
| -------- | ------------------------------------------------- | ---------------------------------------- |
| `GET`    | `/status`                                         | Module-loaded probe                      |
| `POST`   | `/tenants/:tenantId/templates`                    | Create a template                        |
| `GET`    | `/tenants/:tenantId/templates`                    | List templates (`channel`, `status`)     |
| `GET`    | `/tenants/:tenantId/templates/:templateId`        | Read one template                        |
| `PUT`    | `/tenants/:tenantId/templates/:templateId`        | Replace content with a new version       |
| `DELETE` | `/tenants/:tenantId/templates/:templateId`        | Archive a template                       |
| `POST`   | `/tenants/:tenantId/sequences`                    | Create a cadence                         |
| `GET`    | `/tenants/:tenantId/sequences`                    | List cadences                            |
| `GET`    | `/tenants/:tenantId/sequences/:sequenceId`        | Read one cadence                         |
| `POST`   | `/tenants/:tenantId/sequences/:sequenceId/status` | Activate / pause / archive               |
| `POST`   | `/tenants/:tenantId/leads/:leadId/follow-ups`     | Manual follow-up (`Idempotency-Key`)     |
| `GET`    | `/tenants/:tenantId/messages`                     | Outreach history (`status`, `leadId`, …) |
| `GET`    | `/tenants/:tenantId/messages/:messageId`          | Read one message                         |
| `POST`   | `/tenants/:tenantId/dispatch`                     | Tenant-scoped dispatch tick (operations) |
| `GET`    | `/webhooks/:provider`                             | Meta subscription challenge              |
| `POST`   | `/webhooks/:provider`                             | Delivery receipt / inbound opt-out       |

Tenant ids in the path are not authorization. The platform auth layer must resolve the
caller's tenant and verify membership before these routes are exposed publicly.

## Configuration

Injected by the composition root; the module never reads `process.env` or the global config.

| Setting                                          | Default                     | Notes                                             |
| ------------------------------------------------ | --------------------------- | ------------------------------------------------- |
| `OUTREACH_CHANNELS`                              | `email`                     | Enabled channels; a disabled channel fails closed |
| `OUTREACH_SENDER_NAME`                           | `your loft conversion team` | Default `{{senderName}}`                          |
| `OUTREACH_QUIET_HOURS_START` / `_END`            | `20:00` / `08:00`           | Applied to SMS and WhatsApp only                  |
| `OUTREACH_TIME_ZONE`                             | `Europe/London`             | Quiet-hours and daily-limit calendar              |
| `OUTREACH_DAILY_LIMIT`                           | `50`                        | Per tenant unless a sequence overrides it         |
| `OUTREACH_DISPATCH_INTERVAL_MS`                  | `5000`                      | Scheduler tick                                    |
| `OUTREACH_DISPATCH_BATCH_SIZE`                   | `25`                        | Messages claimed per tick                         |
| `OUTREACH_DISPATCH_LEASE_MS`                     | `60000`                     | Prevents two workers sending one message          |
| `OUTREACH_MAX_ATTEMPTS`                          | `5`                         | Provider attempts per message                     |
| `OUTREACH_RETRY_BASE_DELAY_MS` / `_MAX_DELAY_MS` | `30000` / `3600000`         | Exponential backoff bounds                        |
| `SENDGRID_*`, `TWILIO_*`, `WHATSAPP_*`           | unset                       | Required in production for enabled channels       |

## Boundaries

- May import: `src/shared/**`, `src/modules/tenant/index.ts` (verification only),
  `src/modules/discovery/index.ts` (contact lookup only), external packages.
- Must not import: another module's internals, `billing`/`ai-engine`, `src/bootstrap/**`,
  `src/infrastructure/**`, `src/config/**`.
- The ai-engine contract is consumed as an **event**, validated against a local Zod schema, not
  as a compile-time import.
- All reads and writes are tenant-scoped; an inactive tenant pauses dispatch instead of
  sending.

## Internal layout

- `domain/` — channels, templates, message state machine, sequences, enrolments, quiet-hours
  arithmetic, retry policy, suppressions and domain errors.
- `application/` — command/query handlers, the dispatcher, the inbound consumer, the scheduler,
  view DTOs, ports and the tenant guard.
- `infrastructure/` — PostgreSQL adapters for every port, Twilio/SendGrid/WhatsApp clients,
  the composite gateway and the discovery contact adapter.
- `interface/http/` — Zod-validated routes, serialization, webhook challenge and error
  propagation.
