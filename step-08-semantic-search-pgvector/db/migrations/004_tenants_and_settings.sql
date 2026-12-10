-- Step 07: Multi-tenancy metadata (tenants table) and per-company settings.
-- Runs across both the shared database and every dedicated enterprise database.

BEGIN;

CREATE TABLE IF NOT EXISTS public.tenants (
  org_id TEXT PRIMARY KEY,
  tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  db_binding TEXT NOT NULL DEFAULT 'HYPERDRIVE' CHECK (db_binding IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'PKR' CHECK (char_length(currency) BETWEEN 3 AND 10),
  fiscal_year_start INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold NUMERIC(12,2) NOT NULL DEFAULT 10000.00 CHECK (sales_threshold >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.tenants,
  public.company_settings
TO app_runtime;

REVOKE TRUNCATE ON
  public.tenants,
  public.company_settings
FROM app_runtime, PUBLIC;

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_tenants ON public.tenants;
CREATE POLICY tenant_tenants ON public.tenants
  AS PERMISSIVE
  FOR ALL
  TO public
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_company_settings ON public.company_settings;
CREATE POLICY tenant_company_settings ON public.company_settings
  AS PERMISSIVE
  FOR ALL
  TO public
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

COMMIT;
