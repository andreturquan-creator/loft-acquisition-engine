-- Tenant RBAC: replace the scaffold's `member` role with `operator`.
--
-- The platform role vocabulary is owner > admin > operator. `member` was a
-- placeholder from the baseline tenancy migration; mapping it to `operator`
-- preserves the least-privilege intent (day-to-day operations, no billing or
-- scoring administration).
--
-- Zero-downtime notes:
--   * adding a CHECK as NOT VALID takes only a brief ACCESS EXCLUSIVE lock and
--     does not scan the table;
--   * the backfill touches only rows that still carry the legacy value;
--   * VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE, so concurrent reads and
--     writes continue while the constraint is proved over existing rows.

ALTER TABLE tenant.memberships
  DROP CONSTRAINT IF EXISTS memberships_role_check;

ALTER TABLE tenant.memberships
  ALTER COLUMN role SET DEFAULT 'operator';

ALTER TABLE tenant.memberships
  ADD CONSTRAINT memberships_role_check
  CHECK (role IN ('owner', 'admin', 'operator')) NOT VALID;

UPDATE tenant.memberships
SET role = 'operator'
WHERE role = 'member';

ALTER TABLE tenant.memberships
  VALIDATE CONSTRAINT memberships_role_check;
