# Tenant module

## Owns

- Organizations (tenants) and their lifecycle
- Users and organization memberships
- Roles and authorization context
- Trusted tenant resolution for inbound requests

## Data

- Schema: `tenant.*`
- Tables: `organizations`, `users`, `memberships`
- No cross-schema foreign keys. Other contexts store `tenant_id` as a UUID.

## Boundaries

- Public surface: `index.ts`
- May import: `src/shared/**` and external packages
- Must not import: another module, `src/bootstrap/**`, `src/infrastructure/**`

## Planned integration events

- `tenant.organization.created`
- `tenant.organization.suspended`
- `tenant.membership.changed`

## Internal layout

- `domain/` — organization, user and membership invariants
- `application/` — provisioning, invitation and tenant-context use cases
- `infrastructure/` — Postgres repositories and identity-provider adapters
- `interface/http/` — authenticated tenant administration routes
