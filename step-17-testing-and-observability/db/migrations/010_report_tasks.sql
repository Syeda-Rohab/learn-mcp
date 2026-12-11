-- Step 14: MCP Tasks over Cloudflare Workflows (multi-year range, progress %, input_required elicitation, cancellation & idempotency).

BEGIN;

ALTER TABLE public.reports
  ADD COLUMN IF NOT EXISTS end_year INTEGER,
  ADD COLUMN IF NOT EXISTS progress_percent INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS status_message TEXT,
  ADD COLUMN IF NOT EXISTS input_request_json JSONB,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS cancelled_by_user_id TEXT,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancellation_reason TEXT;

UPDATE public.reports
SET end_year = year
WHERE end_year IS NULL;

ALTER TABLE public.reports
  ALTER COLUMN end_year SET NOT NULL;

ALTER TABLE public.reports
  DROP CONSTRAINT IF EXISTS reports_end_year_check;

ALTER TABLE public.reports
  ADD CONSTRAINT reports_end_year_check CHECK (end_year BETWEEN 2000 AND 2100 AND end_year >= year);

ALTER TABLE public.reports
  DROP CONSTRAINT IF EXISTS reports_progress_check;

ALTER TABLE public.reports
  ADD CONSTRAINT reports_progress_check CHECK (progress_percent BETWEEN 0 AND 100);

ALTER TABLE public.reports
  DROP CONSTRAINT IF EXISTS reports_status_check;

ALTER TABLE public.reports
  ADD CONSTRAINT reports_status_check CHECK (
    status IN (
      'running',
      'input_required',
      'awaiting_approval',
      'published',
      'cancelled',
      'refused',
      'failed'
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS reports_org_idempotency_key_uidx
  ON public.reports (org_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

COMMIT;
