-- Step 11: Add idempotency key (`draft_id`) to orders so retried draft submissions
-- never create duplicate orders in Neon across neondb (shared) and neondb_enterprise (dedicated).

BEGIN;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS draft_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS orders_org_draft_id_idx
  ON public.orders (org_id, draft_id)
  WHERE draft_id IS NOT NULL;

COMMIT;
