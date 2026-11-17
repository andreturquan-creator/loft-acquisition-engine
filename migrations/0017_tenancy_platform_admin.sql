-- Platform administration.
--
-- Milestone 1 needs a platform operator who can provision client workspaces and
-- list them. That identity is a role, not a second application: `platform_admin`
-- is the only role that holds `tenant:create` and `tenant:list`. Workspace
-- owners keep `tenant:close`/`tenant:suspend` for their own organisation.
--
-- The CHECK is widened in place. Adding it NOT VALID and validating afterwards
-- keeps the ACCESS EXCLUSIVE lock brief and lets concurrent writes continue.

ALTER TABLE tenant.memberships
  DROP CONSTRAINT IF EXISTS memberships_role_check;

ALTER TABLE tenant.memberships
  ADD CONSTRAINT memberships_role_check
  CHECK (role IN ('owner', 'admin', 'operator', 'platform_admin')) NOT VALID;

ALTER TABLE tenant.memberships
  VALIDATE CONSTRAINT memberships_role_check;

-- Populated on the next authenticated request; nullable for existing rows.
ALTER TABLE tenant.users
  ADD COLUMN last_seen_at timestamptz;

CREATE INDEX memberships_role_idx
  ON tenant.memberships (role);
