-- Outreach module: campaigns and outbound messages.
-- prospect_id is a logical reference to discovery.prospects; no cross-schema FK.

CREATE TABLE outreach.campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  name text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email', 'sms')),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'active', 'paused', 'completed', 'archived')),
  daily_limit integer NOT NULL DEFAULT 50 CHECK (daily_limit > 0 AND daily_limit <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX campaigns_tenant_status_idx ON outreach.campaigns (tenant_id, status);

CREATE TABLE outreach.messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  campaign_id uuid NOT NULL REFERENCES outreach.campaigns (id) ON DELETE CASCADE,
  prospect_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email', 'sms')),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN (
      'queued', 'sending', 'sent', 'delivered', 'bounced', 'failed', 'replied', 'skipped'
    )),
  provider_message_id text,
  subject text,
  body text NOT NULL,
  scheduled_for timestamptz,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX messages_campaign_prospect_channel_uq
  ON outreach.messages (campaign_id, prospect_id, channel);
CREATE INDEX messages_tenant_status_scheduled_idx
  ON outreach.messages (tenant_id, status, scheduled_for);
CREATE INDEX messages_provider_id_idx
  ON outreach.messages (provider_message_id)
  WHERE provider_message_id IS NOT NULL;

CREATE TRIGGER campaigns_set_updated_at
BEFORE UPDATE ON outreach.campaigns
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();

CREATE TRIGGER messages_set_updated_at
BEFORE UPDATE ON outreach.messages
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();
