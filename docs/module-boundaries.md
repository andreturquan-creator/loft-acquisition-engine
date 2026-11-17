# Module boundaries

## Rule of law

A bounded context is a folder under `src/modules/<name>/`. Only its `index.ts` is public.
Everything else is private. The composition root may import `index.ts`. The direct
module-to-module dependencies are `billing → tenant`, `discovery → tenant`,
`ai-engine → tenant`, `outreach → tenant` and `crm → tenant` through `tenant/index.ts`
(verification only), plus `ai-engine → discovery` (`LeadLookup` lead projection),
`outreach → discovery` (`LeadContactLookup` contact projection) and `crm → discovery`
(`CrmLeadDirectory` lead projection and campaign-spend projection). Every other cross-context
interaction must use events or a local projection.

| From \ To           |   Own module   | `shared` |                                                                            Another module                                                                            | `bootstrap` / `app` / `infrastructure` | Global config |     External packages     |
| ------------------- | :------------: | :------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :------------------------------------: | :-----------: | :-----------------------: |
| A module            |       ✅       |    ✅    | ✅ tenant façades (billing, discovery, ai-engine, outreach, crm); ✅ discovery `LeadLookup` (ai-engine), `LeadContactLookup` (outreach) and `CrmLeadDirectory` (crm) |                   ❌                   |      ❌       |            ✅             |
| `shared`            |       ❌       |    ✅    |                                                                                  ❌                                                                                  |                   ❌                   |      ❌       | ✅ (types/utilities only) |
| `bootstrap` / `app` | ✅ public only |    ✅    |                                                                            ✅ public only                                                                            |                   ✅                   |      ✅       |            ✅             |
| `infrastructure`    |       ❌       |    ✅    |                                                                                  ❌                                                                                  |                   ✅                   |      ✅       |            ✅             |

Dependency-cruiser enforces the forbidden cells in `.dependency-cruiser.cjs`:

- Every module is forbidden from importing other modules, except billing, discovery,
  ai-engine, outreach and crm importing `tenant/index.ts`, ai-engine and crm importing
  `discovery/index.ts`, and outreach importing `discovery/index.ts`. Each consumer is
  separately forbidden from deep-importing the producer's internals.
- Modules cannot import the composition root, concrete infrastructure, or the global config
  object. Integration-specific configuration is passed as an explicit factory argument.
- The shared kernel cannot import modules, bootstrap, app, infrastructure, or config.
- The composition root cannot deep-import module internals; it must use `index.ts`.
- Circular dependencies and unresolved imports are errors.

`src/interface/http/middleware/**` is platform policy, not a bounded context. It owns token
verification, tenant resolution and the permission matrix, and it is mounted by the composition
root before any module router. Modules never import it. Instead, `ModuleContext.guards` carries
the `RequestAuthorizationGuards` seam into each router factory, and a module route calls
`guards.authorize(PERMISSIONS.x)` plus `authenticatedTenantId(request)` from the shared kernel.
When a module is constructed in isolation (unit tests, embedding) the guards default to
`permitAllGuards`; the application assembly always injects the real implementation.

Run:

```bash
pnpm test:architecture
```

## Public contract

Each module exposes a factory that receives a `ModuleContext` and returns an `AppModule`:

```ts
// src/modules/tenant/index.ts
export { createTenantModule, TenantModule } from './tenant.module.js';
export type { TenantVerification, TenantVerificationStatus } from './domain/tenant-verification.js';
```

`TenantModule` is the reference implementation: `register()` builds the HTTP router,
`start()`/`stop()` own lifecycle logging, and the factory makes it constructible by the
registry. Module construction wires dependencies and performs no I/O.

```ts
export interface AppModule {
  readonly name: ModuleName;
  readonly mountPath: `/${string}`;
  readonly router: Router;
  start?(): Promise<void> | void;
  stop?(): Promise<void> | void;
  health(): Promise<ModuleHealth> | ModuleHealth;
}
```

Do not export entities, repositories, ORM models, or tables from `index.ts`. The tenant
verification DTO/service types, the billing entitlement contract and discovery's `LeadLookup`
projection are deliberately narrow exceptions. `LeadContactLookup` is a second, explicitly
PII-bearing exception used only by outreach: it is a tenant-scoped read path for the address a
message must reach, and it is exposed on the module instance, never over HTTP. `CrmLeadDirectory`
is the third: the CRM needs contact details plus qualification inputs to render a pipeline and a
deal, so it is exposed on the discovery module instance with a contact-bearing projection, never
over discovery's HTTP surface. Billing, discovery, ai-engine, outreach and crm import only
`tenant/index.ts` for tenant verification; ai-engine and crm import `discovery/index.ts` for their
lead projections, and outreach imports `discovery/index.ts` for contact details. No other
module-to-module import is allowed. Every other cross-context need is an event or a local
projection.

Billing's, discovery's and ai-engine's factories take a second argument:

```ts
// src/bootstrap/modules.ts
createBillingModule(context, {
  tenantVerification: tenantModule, // public verification contract
  stripe: config.integrations.stripe,
});

createDiscoveryModule(context, {
  tenantVerification: tenantModule, // public verification contract
  facebook: config.integrations.facebook,
});

createAiEngineModule(context, {
  tenantVerification: tenantModule, // public verification contract
  leadLookup: discoveryModule, // public LeadLookup projection
});

createOutreachModule(context, {
  tenantVerification: tenantModule, // public verification contract
  leadContacts: discoveryModule, // public LeadContactLookup projection
  providers: config.integrations.outreach, // channel credentials
  dispatch: config.integrations.outreach.dispatch,
  senderName: config.integrations.outreach.senderName,
  quietHours: config.integrations.outreach.quietHours,
  dailyLimit: config.integrations.outreach.dailyLimit,
});

createCrmModule(context, {
  tenantVerification: tenantModule, // public verification contract
  leadDirectory: discoveryModule, // public CrmLeadDirectory projection
  campaignPerformance: discoveryModule, // public campaign-spend projection
});
```

The composition root constructs tenant first, then discovery, then injects those façades into
consumers. No consumer imports the producer's internals, tables or HTTP routes.

## Internal layers

```
interface/http/     controllers, request/response mapping, auth guards
application/        use cases, ports, transaction boundaries, authorization decisions
domain/             entities, value objects, invariants, domain events
infrastructure/     PostgreSQL repositories, provider adapters, outbox implementation
```

Allowed direction: `interface → application → domain`; `infrastructure` implements ports
declared by application/domain. The domain has no framework or database imports.

Recommended shape as use cases land:

```
src/modules/discovery/
├── domain/
│   ├── prospect.ts
│   └── prospect.test.ts
├── application/
│   ├── discover-prospects.ts
│   └── ports/prospect-repository.ts
├── infrastructure/
│   └── postgres-prospect-repository.ts
├── interface/http/
│   └── discovery.routes.ts
├── index.ts
└── discovery.module.ts
```

## Cross-context communication

### Use an event when

- Another context needs to react to a fact (prospect qualified → create outreach draft).
- The producer can complete without the consumer.
- The consumer can tolerate eventual consistency and duplicates.
- The consumer can own a local projection.

### Do not use an event when

- The caller needs an immediate authoritative answer to continue a transaction.
- You are trying to hide a synchronous dependency that should be modeled explicitly.
- You would need to read another schema directly to build a response.

For authoritative reads, the consuming context stores the subset it needs as a projection,
updated from events. If that projection is not viable, revisit the boundary before adding a
direct call.

### The synchronous exceptions

`billing` needs an immediate, authoritative answer to "may this tenant act?" before creating
a checkout session or granting an entitlement. `discovery` needs the same answer before
calling Facebook or accepting a webhook lead, and the webhook route has no tenant path
parameter at all. `ai-engine` needs both: the same tenant answer before grading, plus the
authoritative property type and lifecycle state of a lead it is asked to score. `outreach`
needs the tenant answer before sending, plus the current email or phone number of the lead it
must contact. None of these questions can be eventually consistent, so the consumers depend on
the producer's exported contract — `TenantVerificationService`, discovery's `LeadLookup` and
discovery's `LeadContactLookup` — and receive the module instances through their factories.
The dependencies are one-way and typed at the façade; only `LeadContactLookup` carries PII, and
it is never exposed over HTTP. Any other synchronous cross-context call is still a design error.

## Database rules

| Rule                                        | Reason                                |
| ------------------------------------------- | ------------------------------------- |
| One schema per module                       | Schema changes stay local             |
| No cross-schema foreign keys                | Eliminates distributed write coupling |
| `tenant_id` on every tenant-owned table     | Enables scoped queries and RLS        |
| IDs from other contexts are UUIDs, not FKs  | References are eventual               |
| Migrations are forward-only and checksummed | Reproducible releases                 |
| No ORM models leaking out of infrastructure | Keeps domain persistence-ignorant     |

`migrations/0001_platform.sql` creates schemas and the shared `updated_at` trigger.
`migrations/0007_shared_outbox.sql` defines the durable event table. Outreach already writes
and consumes rows through a consumer-side receipt table (`outreach.event_receipts`); publishing
to other subscribers still requires the relay adapter described in
[architecture.md](architecture.md).

## Lifecycle rules

- Module construction must not perform I/O. It builds routers and wires dependencies.
- `register()` only assembles the HTTP surface; it is idempotent and must not access the network or database.
- Acquire external resources in `start()`; release them in `stop()`.
- Startup is ordered by `MODULE_ORDER`; shutdown is reverse order.
- If a start hook throws, all previously started modules are stopped.
- Health checks must be bounded and must not mutate state.

## Review checklist

Before merging a module change:

- [ ] No import of another module or its tables, except billing/discovery/ai-engine/outreach →
      `tenant/index.ts` verification, ai-engine → discovery/index.ts `LeadLookup`, and
      outreach → discovery/index.ts `LeadContactLookup`.
- [ ] No import of `src/infrastructure` from a module.
- [ ] Cross-context needs are expressed as events or a projection (or a documented façade
      exception for tenant verification, discovery lead lookup and discovery contact lookup).
- [ ] Tenant scope is explicit and tested.
- [ ] SQL is parameterized and indexed for its access path.
- [ ] Migration is additive, forward-only, and has no cross-schema FK.
- [ ] `pnpm test:architecture` passes.
- [ ] New public module export is justified; default to keeping it private.
