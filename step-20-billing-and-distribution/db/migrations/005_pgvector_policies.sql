-- Step 08: pgvector extension, tenant-scoped policy documents & passages, product descriptions + embeddings, and HNSW indexes.
-- Runs across both the shared database and every dedicated enterprise database.

BEGIN;

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line INTEGER NOT NULL CHECK (line >= 1),
  content TEXT NOT NULL,
  embedding vector(1024) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS sku TEXT,
  ADD COLUMN IF NOT EXISTS description TEXT DEFAULT 'Stockroom commercial product stocked for standard wholesale order fulfillment.',
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.policy_documents,
  public.policy_passages
TO app_runtime;

REVOKE TRUNCATE ON
  public.policy_documents,
  public.policy_passages
FROM app_runtime, PUBLIC;

ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_policy_documents ON public.policy_documents;
CREATE POLICY tenant_policy_documents ON public.policy_documents
  AS PERMISSIVE
  FOR ALL
  TO public
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_policy_passages ON public.policy_passages;
CREATE POLICY tenant_policy_passages ON public.policy_passages
  AS PERMISSIVE
  FOR ALL
  TO public
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_products_description_embedding_hnsw
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops);

COMMIT;
