-- Step 12: Background bulk order imports with idempotent order insertion per (org_id, import_id, import_row)
-- and tenant-isolated import tracking tables under forced RLS.

BEGIN;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS import_id TEXT,
  ADD COLUMN IF NOT EXISTS import_row INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS orders_org_import_row_idx
  ON public.orders (org_id, import_id, import_row)
  WHERE import_id IS NOT NULL AND import_row IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'completed', 'refused', 'failed')),
  total_rows INTEGER NOT NULL CHECK (total_rows > 0),
  done_rows INTEGER NOT NULL DEFAULT 0 CHECK (done_rows >= 0),
  failed_rows INTEGER NOT NULL DEFAULT 0 CHECK (failed_rows >= 0),
  refusal_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS public.import_row_results (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number > 0),
  status TEXT NOT NULL CHECK (status IN ('done', 'failed')),
  order_id TEXT,
  error_reason TEXT,
  raw_preview TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id)
    REFERENCES public.imports (org_id, import_id)
    ON DELETE CASCADE
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.imports,
  public.import_row_results
TO app_runtime;

REVOKE TRUNCATE ON
  public.imports,
  public.import_row_results
FROM app_runtime, PUBLIC;

ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_imports ON public.imports;
CREATE POLICY tenant_imports ON public.imports
  AS PERMISSIVE
  FOR ALL
  TO public
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

ALTER TABLE public.import_row_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_row_results FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_import_row_results ON public.import_row_results;
CREATE POLICY tenant_import_row_results ON public.import_row_results
  AS PERMISSIVE
  FOR ALL
  TO public
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

COMMIT;
