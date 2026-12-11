-- Step 10: Extend company_settings with per-company playbook fields.
-- Applies cleanly across both neondb (shared) and neondb_enterprise (dedicated).

BEGIN;

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS sales_target_note TEXT NOT NULL DEFAULT 'Review monthly revenue against target threshold.',
  ADD COLUMN IF NOT EXISTS product_terms TEXT NOT NULL DEFAULT 'Standard Stockroom wholesale invoice and delivery terms apply.',
  ADD COLUMN IF NOT EXISTS signoff_steps TEXT NOT NULL DEFAULT 'Confirm manager sign-off before approving discounts above standard limits.';

COMMIT;
