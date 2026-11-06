-- Billing module: invoice projection used for billing history and dunning.
-- Stripe remains the payment source of truth; these rows mirror webhook facts.
-- tenant_id and stripe_subscription_id are logical references, not foreign keys.

CREATE TABLE billing.invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  stripe_invoice_id text NOT NULL,
  stripe_subscription_id text,
  number text,
  status text NOT NULL
    CHECK (status IN ('draft', 'open', 'paid', 'uncollectible', 'void')),
  currency text NOT NULL
    CHECK (currency ~ '^[a-z]{3}$'),
  amount_due integer NOT NULL
    CHECK (amount_due >= 0),
  amount_paid integer NOT NULL DEFAULT 0
    CHECK (amount_paid >= 0),
  period_start timestamptz,
  period_end timestamptz,
  hosted_invoice_url text,
  invoice_pdf_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT invoices_period_order
    CHECK (period_start IS NULL OR period_end IS NULL OR period_end >= period_start)
);

CREATE UNIQUE INDEX invoices_stripe_id_uq
  ON billing.invoices (stripe_invoice_id);

CREATE INDEX invoices_tenant_created_idx
  ON billing.invoices (tenant_id, created_at DESC);

CREATE TRIGGER invoices_set_updated_at
BEFORE UPDATE ON billing.invoices
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();
