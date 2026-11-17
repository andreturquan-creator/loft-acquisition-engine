-- Discovery intake: first-party homeowner enquiries, marketing campaigns,
-- consent evidence and loft-specific qualification inputs.
--
-- The Facebook leadgen path is additive-compatible: every new column is either
-- nullable or defaulted, so existing rows and the webhook payload keep working.

CREATE TABLE discovery.campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 160),
  channel text NOT NULL DEFAULT 'website'
    CHECK (channel IN ('facebook', 'google', 'website', 'referral', 'other')),
  -- Stable handle used by the public enquiry form. It is scoped to a tenant, so
  -- the same key may be reused by different clients.
  public_key text NOT NULL
    CHECK (public_key ~ '^[a-z0-9]([a-z0-9_-]{0,62}[a-z0-9])?$'),
  external_campaign_id text
    CHECK (external_campaign_id IS NULL OR char_length(external_campaign_id) BETWEEN 1 AND 100),
  utm_source text CHECK (utm_source IS NULL OR char_length(utm_source) BETWEEN 1 AND 100),
  utm_medium text CHECK (utm_medium IS NULL OR char_length(utm_medium) BETWEEN 1 AND 100),
  utm_campaign text CHECK (utm_campaign IS NULL OR char_length(utm_campaign) BETWEEN 1 AND 120),
  landing_page text CHECK (
    landing_page IS NULL OR char_length(landing_page) BETWEEN 1 AND 2048
  ),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'paused', 'archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX campaigns_tenant_public_key_uq
  ON discovery.campaigns (tenant_id, public_key);
CREATE UNIQUE INDEX campaigns_tenant_external_uq
  ON discovery.campaigns (tenant_id, external_campaign_id)
  WHERE external_campaign_id IS NOT NULL;
CREATE INDEX campaigns_tenant_status_idx
  ON discovery.campaigns (tenant_id, status, created_at DESC);

CREATE TRIGGER campaigns_set_updated_at
BEFORE UPDATE ON discovery.campaigns
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();

ALTER TABLE discovery.leads
  ADD COLUMN campaign_key text,
  ADD COLUMN loft_type text
    CHECK (loft_type IS NULL OR loft_type IN (
      'dormer', 'hip_to_gable', 'rooflight', 'mansard', 'unknown'
    )),
  ADD COLUMN timeline text
    CHECK (timeline IS NULL OR timeline IN (
      'immediate', 'within_3_months', 'within_6_months', 'within_12_months',
      'beyond_12_months', 'unknown'
    )),
  ADD COLUMN budget_cents integer
    CHECK (budget_cents IS NULL OR budget_cents BETWEEN 0 AND 100000000),
  ADD COLUMN bedrooms integer
    CHECK (bedrooms IS NULL OR bedrooms BETWEEN 1 AND 20),
  ADD COLUMN suitability text NOT NULL DEFAULT 'unassessed'
    CHECK (suitability IN ('unassessed', 'suitable', 'survey_required', 'unsuitable')),
  -- Consent evidence. A homeowner enquiry may only be stored when
  -- consent_given is true; the API enforces it and the CHECK keeps a direct SQL
  -- insert from bypassing the control.
  ADD COLUMN consent_given boolean NOT NULL DEFAULT false,
  ADD COLUMN consent_at timestamptz,
  ADD COLUMN consent_version text
    CHECK (consent_version IS NULL OR char_length(consent_version) BETWEEN 1 AND 40),
  ADD COLUMN consent_source text
    CHECK (consent_source IS NULL OR char_length(consent_source) BETWEEN 1 AND 120),
  ADD COLUMN marketing_opt_in boolean NOT NULL DEFAULT false,
  ADD COLUMN utm_source text
    CHECK (utm_source IS NULL OR char_length(utm_source) BETWEEN 1 AND 100),
  ADD COLUMN utm_medium text
    CHECK (utm_medium IS NULL OR char_length(utm_medium) BETWEEN 1 AND 100),
  ADD COLUMN utm_campaign text
    CHECK (utm_campaign IS NULL OR char_length(utm_campaign) BETWEEN 1 AND 120),
  ADD COLUMN utm_term text
    CHECK (utm_term IS NULL OR char_length(utm_term) BETWEEN 1 AND 120),
  ADD COLUMN utm_content text
    CHECK (utm_content IS NULL OR char_length(utm_content) BETWEEN 1 AND 120),
  ADD COLUMN landing_page text
    CHECK (landing_page IS NULL OR char_length(landing_page) BETWEEN 1 AND 2048),
  ADD COLUMN referrer text
    CHECK (referrer IS NULL OR char_length(referrer) BETWEEN 1 AND 2048),
  -- Only a salted hash is stored: enough to rate-limit and investigate abuse,
  -- never a raw IP address.
  ADD COLUMN ip_hash text
    CHECK (ip_hash IS NULL OR ip_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN retention_expires_at timestamptz,
  -- Set when a data-subject erasure is honoured. Contact fields are replaced
  -- with NULL and the row is kept so funnel/revenue history stays correct.
  ADD COLUMN redacted_at timestamptz;

-- A first-party enquiry must carry consent; the Facebook path is a
-- form-submission fact and is exempt from this first-party control.
ALTER TABLE discovery.leads
  ADD CONSTRAINT leads_first_party_consent
    CHECK (source = 'facebook' OR consent_given = true);

-- A redacted lead has no contact data by design, so the contact requirement
-- must be satisfied by the redaction marker instead.
ALTER TABLE discovery.leads
  DROP CONSTRAINT leads_contact_required;

ALTER TABLE discovery.leads
  ADD CONSTRAINT leads_contact_required
    CHECK (email IS NOT NULL OR phone IS NOT NULL OR redacted_at IS NOT NULL);

CREATE INDEX leads_tenant_campaign_key_idx
  ON discovery.leads (tenant_id, campaign_key, captured_at DESC);
CREATE INDEX leads_retention_expires_idx
  ON discovery.leads (retention_expires_at)
  WHERE retention_expires_at IS NOT NULL;
