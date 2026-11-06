-- Tenant module: organizations (tenants), users and memberships.

CREATE TABLE tenant.organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT organizations_slug_format
    CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$')
);

CREATE UNIQUE INDEX organizations_slug_uq ON tenant.organizations (slug);

CREATE TABLE tenant.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  display_name text,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'invited', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX users_email_uq ON tenant.users (lower(email));

CREATE TABLE tenant.memberships (
  tenant_id uuid NOT NULL REFERENCES tenant.organizations (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES tenant.users (id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'member'
    CHECK (role IN ('owner', 'admin', 'member')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);

CREATE INDEX memberships_user_id_idx ON tenant.memberships (user_id);

CREATE TRIGGER organizations_set_updated_at
BEFORE UPDATE ON tenant.organizations
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();

CREATE TRIGGER users_set_updated_at
BEFORE UPDATE ON tenant.users
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();
