Live MCP Server URL: https://learn-mcp-step-08.syeda-rohab.workers.dev/mcp

# Step 08: Search by Meaning with pgvector: Answers That Cite or Abstain

## Provisioned Free-Tier Resources
- **Cloudflare Worker:** `learn-mcp-step-08` (with `AI` binding for `@cf/baai/bge-m3`, 1,024 dimensions)
- **D1 Auth Database:** `learn-mcp-step-08-auth` (`a30bd74a-d485-43c1-a2ad-00775c97d797`, Better Auth tables migrated via `/migrate`)
- **Workers KV:** `learn-mcp-step-08-notes` (`7b47ff8435384362ba90aaf5f215dc18`)
- **Neon Branch:** `step-08` (`br-bitter-salad-bizavpgq`, parent `step-07`, Auto-delete disabled / `Expires: Never`)
  - Shared DB `neondb` via Hyperdrive `learn-mcp-step-08-shared` (`57d573e8e88c4b469bab7c53c2bdebc1`, caching disabled)
  - Enterprise DB `neondb_enterprise` via Hyperdrive `learn-mcp-step-08-enterprise` (`bc9f2a2ab16a49f696c6eef10d677c45`, caching disabled)
  - Migration `005_pgvector_policies.sql` applied on both databases (`pgvector` `vector` extension, `policy_documents`, `policy_passages` with `vector(1024)` and forced RLS on `app.current_org_id`, `products` `sku` / `description` / `description_embedding`, plus HNSW indexes).

## Retrieval Measurement, Threshold Tuning, Hybrid Search & Index Cost
- **Chosen similarity threshold:** `0.55` (`DEFAULT_SIMILARITY_THRESHOLD` in [src/embed.ts](src/embed.ts) and [evals/retrieval.json](evals/retrieval.json)).
- **Measured with real `@cf/baai/bge-m3` (`npm run eval:retrieval -- --real`):**
  - **Found in top-3 (policy):** **10/10** (`minHit = 0.6406`)
  - **Correct abstentions:** **2/2** (`maxAbstain = 0.4692`)
  - **Product semantic query (`do we sell anything for keeping vaccines cold`):** **1/1** (`SKU-4471-B`)
  - **Margin:** `0.55` sits cleanly between max off-topic score (`0.4692`) and min in-policy score (`0.6406`).
- **Offline CI gate (`USE_TEST_EMBEDDER=1 npm run eval:retrieval` in [.github/workflows/step-08-tests.yml](../.github/workflows/step-08-tests.yml)):**
  - **Found in top-3 (policy):** **10/10** (`minHit = 0.6130`)
  - **Correct abstentions:** **2/2** (`maxAbstain = 0.0969`)
  - **Product code benchmark (why hybrid search earned its place):** **0/3** with semantic-only vs **3/3** with hybrid search (`find_products` merges cosine similarity, Postgres `ts_rank_cd`, and SKU/exact-code match).
- **`EXPLAIN (ANALYZE, BUFFERS)` & cost at scale (`npm run explain:search`):**
  - At bootcamp scale (9 passages per tenant), Postgres selects `Bitmap Index Scan` on `policy_passages_pkey` + `top-N heapsort` in `0.132 ms` (exact and faster than scanning an approximate HNSW graph). When `enable_seqscan = off` is set or tables grow to thousands of passages, `idx_policy_passages_embedding_hnsw` and `idx_products_description_embedding_hnsw` take over.
  - **Storage & Workers AI estimate per 1,000 passages:** Each `vector(1024)` consumes ~`4 KB` raw (~`4 MB` for 1,000 passages, ~`8–10 MB` with text, MVCC tuple headers, and HNSW graph). Embedding 1,000 short passages (~50 tokens each) with `@cf/baai/bge-m3` fits well inside Cloudflare Workers AI's free daily allowance of 10,000 Neurons/day (~$0 within free tier).

## Verification & Client Screenshots
- **TypeScript (`tsc --noEmit`):** passed (`0` errors).
- **Unit & cross-tenant suite (`USE_TEST_EMBEDDER=1 npm run test:tenancy`):** **5/5** passed ([test/tenancy/cross-tenant.test.ts](test/tenancy/cross-tenant.test.ts), covering 1,024-dim validation, tenant-isolated pgvector lookup, citations/abstention, hybrid SKU/semantic product search, and admin-only `add_policy_document`).
- **CI Workflow:** [.github/workflows/step-08-tests.yml](../.github/workflows/step-08-tests.yml) runs `npm ci`, typecheck, `test:tenancy`, and `eval:retrieval` offline with `USE_TEST_EMBEDDER=1`.
- **Claude Free (`claude.png`):** Connected as `alpha.owner@stockroom.test` (`Alpha Owner's Company`, `shared` tier); answered 15% new-customer discount with `discounts.md`, line 2 (10% max) and line 4 (>12% manager sign-off), abstained on company travel-card flights, and found `Insulated Vaccine Cooler Box` (`SKU-4471-B`). Disconnected temporary connector afterward.
- **ChatGPT Free (`chatgpt.png`):** Connected as `beta.owner@stockroom.test` (`Beta Enterprise's Company`, `enterprise` tier); answered the same 15% question with `discounts.md`, line 2 (up to 20% annual contract), explicitly returned `abstained: true` (`0.3671 < 0.55`) on pet/dress-code query, and found `Digital Cold-Chain Temperature Logger` (`SKU-8830-C`, similarity `0.7648`, exact code match). Disconnected temporary connector afterward.
- **Local `workerd` Vitest note & manual items remaining:** `npm test` (`@cloudflare/vitest-plugin`) remains blocked on Windows due to outdated Microsoft Visual C++ Redistributable (`#0xc0000005`), and the **5-minute Project Defence video** (`SUBMITTING.md` section 10) + submission form update are pending learner recording.
- **Project defence video:** Pending learner recording (link to be added before form submission).

## Reflection
- **What I learned:** Keeping `vector(1024)` embeddings in the same Postgres tables and under the same forced `app.current_org_id` row-level security gives semantic search, hybrid SKU lookup, citations, and abstentions zero extra tenancy cracks.
- **What was hard and how I got past it:** Calibrating one similarity threshold (`0.55`) cleanly across both real `@cf/baai/bge-m3` embeddings (`0.4692` abstain vs `0.6406` min hit) and the offline deterministic CI embedder without letting stopwords skew short policy queries, plus using `GENERATED ALWAYS AS IDENTITY` inserts when seeding sample products in `embed.cjs`.
- **What I will learn next on my own:** How to turn tool outputs from plain JSON into interactive React MCP Apps widgets in Step 09 using `@modelcontextprotocol/ext-apps` without locking into one client's proprietary UI APIs.
