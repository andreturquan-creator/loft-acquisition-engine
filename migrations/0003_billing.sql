-- Billing module: Stripe customer mapping, subscriptions and webhook idempotency.
-- tenant_id is a logical reference to tenant.organizations; no cross-schema FK.

CREATE TABLE billing.customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  stripe_customer_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX customers_tenant_uq ON billing.customers (tenant_id);
CREATE UNIQUE INDEX customers_stripe_id_uq ON billing.customers (stripe_customer_id);

CREATE TABLE billing.subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  stripe_subscription_id text NOT NULL,
  plan_code text NOT NULL,
  status text NOT NULL
    CHECK (status IN ('trialing', 'active', 'past_due', 'canceled', 'incomplete', 'unpaid')),
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX subscriptions_stripe_id_uq
  ON billing.subscriptions (stripe_subscription_id);
CREATE INDEX subscriptions_tenant_status_idx
  ON billing.subscriptions (tenant_id, status);

CREATE TABLE billing.webhook_events (
  stripe_event_id text PRIMARY KEY,
  event_type text NOT NULL,
  status text NOT NULL DEFAULT 'received'
    CHECK (status IN ('received', 'processed', 'failed', 'ignored')),
  payload jsonb NOT NULL,
  error_message text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);

CREATE INDEX webhook_events_status_received_idx
  ON billing.webhook_events (status, received_at);

CREATE TRIGGER customers_set_updated_at
BEFORE UPDATE ON billing.customers
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();

CREATE TRIGGER subscriptions_set_updated_at
BEFORE UPDATE ON billing.subscriptions
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();
