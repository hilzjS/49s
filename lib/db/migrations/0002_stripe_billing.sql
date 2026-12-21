-- Stripe billing integration: price mapping, subscription link columns,
-- payment dedupe, and USD pricing. Safe to run repeatedly.

-- ---------------------------------------------------------------------------
-- plans: map each plan to its Stripe product/price
-- ---------------------------------------------------------------------------
ALTER TABLE public.plans ADD COLUMN IF NOT EXISTS stripe_product_id text;
ALTER TABLE public.plans ADD COLUMN IF NOT EXISTS stripe_price_id text;

-- ---------------------------------------------------------------------------
-- subscriptions: link rows to Stripe customer/subscription objects
-- ---------------------------------------------------------------------------
ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS stripe_customer_id text;
ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS stripe_subscription_id text;

-- One subscription row per user so the Stripe webhook can upsert cleanly.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'subscriptions_user_id_key'
  ) THEN
    DELETE FROM public.subscriptions a
    USING public.subscriptions b
    WHERE a.user_id = b.user_id AND a.created_at < b.created_at;
    ALTER TABLE public.subscriptions
      ADD CONSTRAINT subscriptions_user_id_key UNIQUE (user_id);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- payments: dedupe Stripe invoices (webhooks can be delivered more than once)
-- ---------------------------------------------------------------------------
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS stripe_invoice_id text;
CREATE UNIQUE INDEX IF NOT EXISTS payments_stripe_invoice_id_key
  ON public.payments (stripe_invoice_id)
  WHERE stripe_invoice_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- USD pricing (the Stripe account collects USD)
-- ---------------------------------------------------------------------------
UPDATE public.plans SET currency = 'USD', price_cents = 1499
  WHERE id = 'pro' AND currency = 'GBP';
UPDATE public.plans SET currency = 'USD', price_cents = 3999
  WHERE id = 'vip' AND currency = 'GBP';
