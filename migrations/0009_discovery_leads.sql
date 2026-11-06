-- Discovery module: Facebook marketing connections, campaign cache and lead intake.
--
-- Tenant ids are logical references (no cross-schema foreign keys). All tables
-- are tenant-scoped and every query in the discovery repository filters by
-- tenant_id. Lead captures are paired with a shared.outbox_events row so the
-- ai-engine can grade them asynchronously.

CREATE TABLE discovery.ad_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  provider text NOT NULL DEFAULT 'facebook'
    CHECK (provider IN ('facebook')),
  external_account_id text NOT NULL
    CHECK (external_account_id ~ '^act_[0-9]{5,32}$'),
  account_name text NOT NULL
    CHECK (char_length(account_name) BETWEEN 1 AND 200),
  -- Facebook Page that owns the lead forms. It is the routing key used by the
  -- leadgen webhook, which cannot carry a tenant id.
  page_id text
    CHECK (page_id IS NULL OR page_id ~ '^[0-9]{5,32}$'),
  currency text NOT NULL
    CHECK (currency ~ '^[A-Z]{3}$'),
  timezone text NOT NULL
    CHECK (char_length(timezone) BETWEEN 1 AND 64),
  -- AES-256-GCM envelope produced by the discovery token cipher. Never plaintext:
  -- the repository has no knowledge of the key and the API never returns it.
  access_token_ciphertext text NOT NULL
    CHECK (char_length(access_token_ciphertext) BETWEEN 1 AND 4096),
  token_expires_at timestamptz,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'revoked', 'expired')),
  last_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX ad_accounts_tenant_external_uq
  ON discovery.ad_accounts (tenant_id, provider, external_account_id);
-- A Page can route leads to exactly one tenant.
CREATE UNIQUE INDEX ad_accounts_provider_page_uq
  ON discovery.ad_accounts (provider, page_id)
  WHERE page_id IS NOT NULL;
CREATE INDEX ad_accounts_tenant_status_idx
  ON discovery.ad_accounts (tenant_id, status, created_at DESC);

CREATE TABLE discovery.campaign_metrics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  ad_account_id uuid NOT NULL REFERENCES discovery.ad_accounts (id) ON DELETE CASCADE,
  external_campaign_id text NOT NULL
    CHECK (char_length(external_campaign_id) BETWEEN 1 AND 100),
  name text NOT NULL
    CHECK (char_length(name) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'unknown'
    CHECK (status IN ('active', 'paused', 'archived', 'completed', 'unknown')),
  objective text
    CHECK (objective IS NULL OR char_length(objective) BETWEEN 1 AND 100),
  daily_budget integer
    CHECK (daily_budget IS NULL OR daily_budget BETWEEN 0 AND 100000000),
  lifetime_budget integer
    CHECK (lifetime_budget IS NULL OR lifetime_budget BETWEEN 0 AND 100000000),
  spend_cents integer NOT NULL DEFAULT 0
    CHECK (spend_cents >= 0),
  impressions integer NOT NULL DEFAULT 0
    CHECK (impressions >= 0),
  clicks integer NOT NULL DEFAULT 0
    CHECK (clicks >= 0),
  leads integer NOT NULL DEFAULT 0
    CHECK (leads >= 0),
  synced_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX campaign_metrics_tenant_campaign_uq
  ON discovery.campaign_metrics (tenant_id, external_campaign_id);
CREATE INDEX campaign_metrics_account_spend_idx
  ON discovery.campaign_metrics (ad_account_id, spend_cents DESC);

CREATE TABLE discovery.leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  ad_account_id uuid REFERENCES discovery.ad_accounts (id) ON DELETE SET NULL,
  source text NOT NULL DEFAULT 'facebook'
    CHECK (source IN ('facebook', 'website', 'manual')),
  external_lead_id text NOT NULL
    CHECK (char_length(external_lead_id) BETWEEN 1 AND 255),
  form_id text,
  campaign_id text,
  ad_id text,
  full_name text
    CHECK (full_name IS NULL OR char_length(full_name) BETWEEN 1 AND 160),
  email text,
  phone text,
  postcode text,
  property_type text
    CHECK (property_type IS NULL OR char_length(property_type) BETWEEN 1 AND 80),
  message text
    CHECK (message IS NULL OR char_length(message) BETWEEN 1 AND 2000),
  status text NOT NULL DEFAULT 'new'
    CHECK (status IN (
      'new', 'contact_attempted', 'qualified', 'unqualified', 'converted', 'archived'
    )),
  warmth text NOT NULL DEFAULT 'warm'
    CHECK (warmth IN ('hot', 'warm', 'cool', 'cold')),
  raw_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  captured_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT leads_contact_required
    CHECK (email IS NOT NULL OR phone IS NOT NULL),
  CONSTRAINT leads_email_format
    CHECK (
      email IS NULL
      OR email ~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
    )
);

-- Idempotent webhook intake: a duplicate leadgen id can never create a second
-- lead or a second outbox event.
CREATE UNIQUE INDEX leads_tenant_source_external_uq
  ON discovery.leads (tenant_id, source, external_lead_id);
CREATE INDEX leads_tenant_status_idx
  ON discovery.leads (tenant_id, status, captured_at DESC);
CREATE INDEX leads_tenant_warmth_idx
  ON discovery.leads (tenant_id, warmth, captured_at DESC);
CREATE INDEX leads_ad_account_idx
  ON discovery.leads (ad_account_id, captured_at DESC);

CREATE TRIGGER ad_accounts_set_updated_at
BEFORE UPDATE ON discovery.ad_accounts
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();

CREATE TRIGGER campaign_metrics_set_updated_at
BEFORE UPDATE ON discovery.campaign_metrics
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();

CREATE TRIGGER leads_set_updated_at
BEFORE UPDATE ON discovery.leads
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();
