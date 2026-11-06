# ADR 0001: Modular monolith with schema-per-context

- **Status:** Accepted
- **Date:** 2026-10-26
- **Deciders:** Principal Architecture

## Context

The product must serve a small number of B2B contractors (tenants) with workflows spanning
tenant administration, subscriptions, lead discovery, AI qualification, and outreach. The
initial team is small and the domain is still being validated. Premature microservices would
add network failure modes, distributed tracing, duplicated auth, and cross-service
transactions without proven scaling pressure.

At the same time, an unstructured Express monolith would let billing, discovery, AI, and
outreach code call each other freely. That coupling is the main long-term risk: it makes the
schema impossible to reason about and blocks any future extraction.

## Decision

Build one deployable with five bounded contexts in one repository and one PostgreSQL
database:

1. Each context owns a folder and a PostgreSQL schema.
2. A context exposes only a factory from its `index.ts`.
3. Cross-context integration uses events or local projections, never direct imports.
4. A composition root wires concrete adapters into module factories.
5. Dependency-cruiser makes boundary violations fail CI.
6. Migrations are forward-only and checksum-verified.
7. Deployment is a single stateless container; horizontal scaling uses shared PostgreSQL.

## Consequences

### Positive

- One transaction boundary and one database to operate in the first phase.
- Refactoring across a context stays local.
- Boundaries are executable, not tribal knowledge.
- A context can be extracted later with limited domain change.
- Small operational surface: one deployable, one migration path.

### Negative

- Cross-context consistency is eventual; consumers need idempotency and projections.
- The shared database is a single scaling and availability unit until extraction.
- The team must resist "just one import" shortcuts; CI catches them.
- In-process events are lost on restart; a transactional outbox is required before
  production side effects rely on events.
- Schema-per-context requires more explicit SQL and no cross-schema ORM conveniences.

### Neutral

- TypeScript and Express are implementation details; the contracts would survive a framework
  change.
- Tenant isolation starts application-enforced and will add PostgreSQL RLS as defense in
  depth.

## Alternatives considered

**Single unstructured Express app.** Fastest initially, but no enforceable boundary and
high risk of schema coupling. Rejected.

**Microservices from day one.** Strong isolation but too much operational and consistency
overhead for an unvalidated product. Deferred.

**Shared public TypeScript contracts imported directly.** Convenient but creates a compile-
time graph between contexts and changes deployment coupling. Rejected in favor of events and
local projections.

**Database-per-context.** Stronger isolation but multiplies operational cost. A schema-per-
context is the right first step; the migration path to separate databases remains open.
