-- Step 20: Billing Plans, Company Subscriptions, Checkout Sessions, and Idempotent Stripe Webhooks

BEGIN;

CREATE TABLE IF NOT EXISTS public.billing_plans (
  plan_id TEXT PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
  display_name TEXT NOT NULL,
  monthly_price_cents INTEGER NOT NULL CHECK (monthly_price_cents >= 0),
  monthly_call_limit INTEGER NOT NULL CHECK (monthly_call_limit > 0),
  max_report_years INTEGER NOT NULL CHECK (max_report_years > 0),
  stripe_price_lookup_key TEXT NOT NULL
);

INSERT INTO public.billing_plans
  (plan_id, display_name, monthly_price_cents, monthly_call_limit, max_report_years, stripe_price_lookup_key)
VALUES
  ('free', 'Free Starter', 0, 5, 1, 'free_tier'),
  ('pro', 'Pro Growth', 2900, 2000, 5, 'price_stockroom_pro_monthly'),
  ('team', 'Team Scale', 9900, 10000, 20, 'price_stockroom_team_monthly')
ON CONFLICT (plan_id) DO UPDATE
  SET display_name = EXCLUDED.display_name,
      monthly_price_cents = EXCLUDED.monthly_price_cents,
      monthly_call_limit = EXCLUDED.monthly_call_limit,
      max_report_years = EXCLUDED.max_report_years,
      stripe_price_lookup_key = EXCLUDED.stripe_price_lookup_key;

CREATE TABLE IF NOT EXISTS public.company_plans (
  org_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES public.billing_plans (plan_id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'canceled')),
  monthly_call_limit INTEGER NOT NULL DEFAULT 5 CHECK (monthly_call_limit > 0),
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  last_event_created BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.billing_checkout_sessions (
  session_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  requested_plan_id TEXT NOT NULL REFERENCES public.billing_plans (plan_id),
  created_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'expired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.stripe_webhook_events (
  org_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_created BIGINT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, event_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS stripe_webhook_events_event_id_uidx
  ON public.stripe_webhook_events (event_id);

ALTER TABLE public.billing_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_plans FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS billing_plans_read_all ON public.billing_plans;
CREATE POLICY billing_plans_read_all ON public.billing_plans
  FOR SELECT USING (true);

ALTER TABLE public.company_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_plans FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.company_plans;
CREATE POLICY tenant_isolation ON public.company_plans
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

ALTER TABLE public.billing_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_checkout_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.billing_checkout_sessions;
CREATE POLICY tenant_isolation ON public.billing_checkout_sessions
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

ALTER TABLE public.stripe_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_webhook_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.stripe_webhook_events;
CREATE POLICY tenant_isolation ON public.stripe_webhook_events
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

-- Narrow webhook lookups: return ONLY the owning org_id for a recorded Checkout session or Stripe subscription,
-- never reading metadata or trusting client-supplied org IDs.
CREATE OR REPLACE FUNCTION public.lookup_checkout_session_org(p_session_id TEXT)
RETURNS TABLE(org_id TEXT, requested_plan_id TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT bcs.org_id, bcs.requested_plan_id
  FROM public.billing_checkout_sessions bcs
  WHERE bcs.session_id = p_session_id
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.lookup_subscription_org(p_subscription_id TEXT)
RETURNS TABLE(org_id TEXT, plan_id TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT cp.org_id, cp.plan_id
  FROM public.company_plans cp
  WHERE cp.stripe_subscription_id = p_subscription_id
  LIMIT 1;
$$;

GRANT SELECT ON public.billing_plans TO PUBLIC;

COMMIT;
