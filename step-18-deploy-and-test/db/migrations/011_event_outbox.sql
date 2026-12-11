-- Step 15: Transactional Outbox & Tenant-Scoped Events (`order.created`, `sales.threshold_reached`).
-- Ensures an outbox event is written atomically in the same transaction as the order,
-- never emitted on rollback, never lost if Queue publish fails, and scoped strictly by org_id RLS.

BEGIN;

CREATE TABLE IF NOT EXISTS public.event_outbox (
  event_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  event_name TEXT NOT NULL CHECK (event_name IN ('order.created', 'sales.threshold_reached')),
  cursor_seq BIGSERIAL NOT NULL,
  dedup_key TEXT,
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'queued', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  queued_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS event_outbox_org_dedup_uidx
  ON public.event_outbox (org_id, event_name, dedup_key)
  WHERE dedup_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS event_outbox_org_cursor_idx
  ON public.event_outbox (org_id, cursor_seq DESC);

CREATE INDEX IF NOT EXISTS event_outbox_org_pending_idx
  ON public.event_outbox (org_id, status, created_at ASC);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.event_outbox
TO app_runtime;

GRANT USAGE, SELECT ON SEQUENCE public.event_outbox_cursor_seq_seq TO app_runtime;

REVOKE TRUNCATE ON
  public.event_outbox
FROM app_runtime, PUBLIC;

ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_event_outbox ON public.event_outbox;
CREATE POLICY tenant_event_outbox ON public.event_outbox
  AS PERMISSIVE
  FOR ALL
  TO public
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

COMMIT;
