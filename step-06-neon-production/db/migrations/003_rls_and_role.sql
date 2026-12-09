-- Reference snapshot of the live Step 06 Neon security setup (role + forced RLS).
-- Already applied directly in Neon on branch `step-06` (`ep-blue-block-bi0avdxz`).
-- Do NOT re-run `db/migrate.cjs` against `step-06` unless `public.schema_migrations` is initialized first.

BEGIN;

-- 1. Least-privilege runtime role (no SUPERUSER, no BYPASSRLS, no DDL ownership)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    CREATE ROLE app_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  ELSE
    ALTER ROLE app_runtime NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.categories,
  public.customers,
  public.products,
  public.orders,
  public.order_items
TO app_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_runtime;

-- Close lesson 19.10 TRUNCATE gap (RLS does not apply to TRUNCATE)
REVOKE TRUNCATE ON
  public.categories,
  public.customers,
  public.products,
  public.orders,
  public.order_items
FROM app_runtime, PUBLIC;

-- 2. Enable and FORCE row-level security on all five business tables
ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories FORCE ROW LEVEL SECURITY;

ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers FORCE ROW LEVEL SECURITY;

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;

ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;

-- 3. Fail-closed tenant policies matching src/sales.ts (`app.current_org_id`)
DROP POLICY IF EXISTS tenant_categories ON public.categories;
CREATE POLICY tenant_categories ON public.categories
  AS PERMISSIVE
  FOR ALL
  TO public
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

DROP POLICY IF EXISTS tenant_customers ON public.customers;
CREATE POLICY tenant_customers ON public.customers
  AS PERMISSIVE
  FOR ALL
  TO public
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

DROP POLICY IF EXISTS tenant_products ON public.products;
CREATE POLICY tenant_products ON public.products
  AS PERMISSIVE
  FOR ALL
  TO public
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

DROP POLICY IF EXISTS tenant_orders ON public.orders;
CREATE POLICY tenant_orders ON public.orders
  AS PERMISSIVE
  FOR ALL
  TO public
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

DROP POLICY IF EXISTS tenant_order_items ON public.order_items;
CREATE POLICY tenant_order_items ON public.order_items
  AS PERMISSIVE
  FOR ALL
  TO public
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

COMMIT;
