-- Stockroom Inventory Capstone (Step 21) — Clean 3NF Schema & Forced Multi-Tenant RLS
BEGIN;

CREATE TABLE IF NOT EXISTS public.tenants (
  org_id TEXT PRIMARY KEY,
  tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared')),
  db_binding TEXT NOT NULL DEFAULT 'HYPERDRIVE' CHECK (db_binding IN ('HYPERDRIVE')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'USD',
  default_reorder_threshold INTEGER NOT NULL DEFAULT 15 CHECK (default_reorder_threshold >= 0),
  approval_required_over NUMERIC(12,2) NOT NULL DEFAULT 2500.00 CHECK (approval_required_over >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.suppliers (
  org_id TEXT NOT NULL,
  supplier_id BIGINT GENERATED ALWAYS AS IDENTITY,
  supplier_name TEXT NOT NULL,
  contact_email TEXT NOT NULL,
  lead_time_days INTEGER NOT NULL DEFAULT 5 CHECK (lead_time_days >= 0),
  payment_terms TEXT NOT NULL DEFAULT 'Net 30',
  notes TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (org_id, supplier_id),
  UNIQUE (org_id, supplier_name)
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id TEXT NOT NULL,
  product_id BIGINT GENERATED ALWAYS AS IDENTITY,
  sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category TEXT NOT NULL,
  primary_supplier_id BIGINT NOT NULL,
  warehouse_location TEXT NOT NULL,
  unit_cost NUMERIC(10,2) NOT NULL CHECK (unit_cost >= 0),
  on_hand_qty INTEGER NOT NULL DEFAULT 0 CHECK (on_hand_qty >= 0),
  reorder_point INTEGER NOT NULL DEFAULT 15 CHECK (reorder_point >= 0),
  reorder_qty INTEGER NOT NULL DEFAULT 50 CHECK (reorder_qty > 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, primary_supplier_id)
    REFERENCES public.suppliers(org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS public.stock_movements (
  org_id TEXT NOT NULL,
  movement_id BIGINT GENERATED ALWAYS AS IDENTITY,
  product_id BIGINT NOT NULL,
  movement_type TEXT NOT NULL CHECK (movement_type IN ('receipt', 'issue', 'adjustment')),
  quantity_delta INTEGER NOT NULL CHECK (quantity_delta <> 0),
  reference_code TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  actor_user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products(org_id, product_id)
);

CREATE TABLE IF NOT EXISTS public.purchase_orders (
  org_id TEXT NOT NULL,
  po_id TEXT NOT NULL,
  supplier_id BIGINT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_approval', 'ordered', 'received', 'cancelled')),
  created_by_user_id TEXT NOT NULL,
  approved_by_user_id TEXT,
  expected_delivery_date DATE,
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, po_id),
  FOREIGN KEY (org_id, supplier_id)
    REFERENCES public.suppliers(org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS public.purchase_order_items (
  org_id TEXT NOT NULL,
  po_item_id BIGINT GENERATED ALWAYS AS IDENTITY,
  po_id TEXT NOT NULL,
  product_id BIGINT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_cost NUMERIC(10,2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_item_id),
  UNIQUE (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id)
    REFERENCES public.purchase_orders(org_id, po_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products(org_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_products_org_low_stock
  ON public.products (org_id, on_hand_qty, reorder_point);
CREATE INDEX IF NOT EXISTS idx_po_org_status
  ON public.purchase_orders (org_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_movements_org_product
  ON public.stock_movements (org_id, product_id, created_at DESC);

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_tenants ON public.tenants;
CREATE POLICY tenant_isolation_tenants ON public.tenants
  USING (org_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_company_settings ON public.company_settings;
CREATE POLICY tenant_isolation_company_settings ON public.company_settings
  USING (org_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE public.suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.suppliers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_suppliers ON public.suppliers;
CREATE POLICY tenant_isolation_suppliers ON public.suppliers
  USING (org_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_products ON public.products;
CREATE POLICY tenant_isolation_products ON public.products
  USING (org_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE public.stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_movements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_stock_movements ON public.stock_movements;
CREATE POLICY tenant_isolation_stock_movements ON public.stock_movements
  USING (org_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE public.purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_purchase_orders ON public.purchase_orders;
CREATE POLICY tenant_isolation_purchase_orders ON public.purchase_orders
  USING (org_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE public.purchase_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_purchase_order_items ON public.purchase_order_items;
CREATE POLICY tenant_isolation_purchase_order_items ON public.purchase_order_items
  USING (org_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.current_org_id', true), ''));

COMMIT;
