-- Step 13: Durable sales reports built by GenerateSalesReportWorkflow under forced tenant RLS.

BEGIN;

CREATE TABLE IF NOT EXISTS public.reports (
  org_id TEXT NOT NULL,
  report_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'failed')),
  current_step TEXT NOT NULL DEFAULT 'queued',
  total_orders INTEGER NOT NULL DEFAULT 0 CHECK (total_orders >= 0),
  total_units INTEGER NOT NULL DEFAULT 0 CHECK (total_units >= 0),
  total_revenue NUMERIC(14,2) NOT NULL DEFAULT 0,
  summary_json JSONB,
  approved_by_user_id TEXT,
  approved_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  error_reason TEXT,
  refusal_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, report_id),
  UNIQUE (org_id, run_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.reports
TO app_runtime;

REVOKE TRUNCATE ON
  public.reports
FROM app_runtime, PUBLIC;

ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_reports ON public.reports;
CREATE POLICY tenant_reports ON public.reports
  AS PERMISSIVE
  FOR ALL
  TO public
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

COMMIT;
