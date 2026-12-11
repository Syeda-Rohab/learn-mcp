import * as z from "zod/v4";
import { McpServer } from "@modelcontextprotocol/server";
import { enforceSearchRateLimit, enforceWriteRateLimit, type UserStateDeps } from "./rateLimit";
import { sanitizeUntrustedText, UNTRUSTED_DATA_NOTICE } from "./security";
import {
  assertAdmin,
  TenantAccessError,
  type TenantContext,
} from "./tenant";
import { withTenantDb, type HyperdriveBindings } from "./tenantRouter";
import {
  DEFAULT_SIMILARITY_THRESHOLD,
  embedOne,
  embedTexts,
  toPgVectorLiteral,
  type EmbedOptions,
} from "./embed";

export const MAX_POLICY_CHARS = 16000;
export const MAX_POLICY_PASSAGES = 50;
export const PRODUCT_SIMILARITY_THRESHOLD = 0.32;

export interface ParsedPassage {
  line: number;
  content: string;
}

export interface PolicyToolsDeps extends UserStateDeps {
  embed?: EmbedOptions;
  hyperdriveBindings?: HyperdriveBindings;
  similarityThreshold?: number;
}

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{
      type: "text" as const,
      text: message,
    }],
  };
}

/**
 * Splits a policy document into one passage per non-empty rule line, preserving exact 1-based line numbers
 * so every cited passage maps directly back to the source file line.
 */
export function parsePolicyPassages(content: string): ParsedPassage[] {
  const passages: ParsedPassage[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || /^#{1,6}\s+/.test(trimmed)) {
      continue;
    }
    passages.push({
      line: i + 1,
      content: trimmed,
    });
  }

  return passages;
}

export function registerPolicyTools(
  server: McpServer,
  resolveCtx: () => Promise<TenantContext>,
  deps: PolicyToolsDeps = {},
) {
  const threshold = deps.similarityThreshold ?? DEFAULT_SIMILARITY_THRESHOLD;

  server.registerTool(
    "search_sales_policy",
    {
      description:
        "Search the signed-in company's sales policy documents by meaning (pgvector cosine similarity). " +
        "Cite every answer with the exact document_id and line number returned. " +
        "If abstained is true, tell the user plainly that the company's policies do not cover this question.",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(500),
        limit: z.number().int().min(1).max(3).default(3),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ query, limit }) => {
      const ctx = await resolveCtx();
      const searchLimited = await enforceSearchRateLimit(ctx, deps);
      if (searchLimited) return searchLimited;
      const queryVec = await embedOne(query, deps.embed);
      const vectorLiteral = toPgVectorLiteral(queryVec);

      const rows = await withTenantDb(
        ctx,
        async (db) => {
          const res = await db.query<{
            document_id: string;
            line: number;
            content: string;
            similarity: number;
          }>(
            `SELECT p.document_id, p.line, p.content,
                    ROUND((1 - (p.embedding <=> $1::vector))::numeric, 4)::float8 AS similarity
             FROM policy_passages p
             WHERE p.org_id = $2
             ORDER BY p.embedding <=> $1::vector ASC, p.document_id ASC, p.line ASC
             LIMIT $3`,
            [vectorLiteral, ctx.orgId, limit],
          );
          return res.rows;
        },
        deps.hyperdriveBindings,
      );

      const matches = rows
        .map((row) => ({
          document: row.document_id,
          line: Number(row.line),
          content: sanitizeUntrustedText(row.content, 800),
          similarity: Number(row.similarity),
        }))
        .filter((row) => row.similarity >= threshold);

      if (matches.length === 0) {
        const bestSimilarity = rows[0] ? Number(rows[0].similarity) : null;
        const payload = {
          orgId: ctx.orgId,
          tier: ctx.tier,
          abstained: true,
          threshold,
          bestSimilarity,
          matches: [],
          message:
            "No company policy passage met the similarity threshold. Tell the user plainly that the company's sales policies do not cover this question.",
        };
        return {
          structuredContent: payload,
          content: [{
            type: "text" as const,
            text: JSON.stringify(payload, null, 2),
          }],
        };
      }

      const payload = {
        orgId: ctx.orgId,
        tier: ctx.tier,
        abstained: false,
        threshold,
        matches,
        citationNote: "Cite document and line number for every claim.",
      };
      return {
        structuredContent: payload,
        content: [{
          type: "text" as const,
          text: JSON.stringify(payload, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "find_products",
    {
      description:
        "Find company products by meaning on their descriptions combined with full-text and SKU code matching. " +
        "Cite product_id, sku, and product_name from the results.",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(300),
        limit: z.number().int().min(1).max(10).default(5),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ query, limit }) => {
      const ctx = await resolveCtx();
      const searchLimited = await enforceSearchRateLimit(ctx, deps);
      if (searchLimited) return searchLimited;
      const queryVec = await embedOne(query, deps.embed);
      const vectorLiteral = toPgVectorLiteral(queryVec);
      const codeMatch = query.match(/[A-Za-z]{2,}-\d+[A-Za-z0-9-]*/)?.[0] ?? query;

      const rows = await withTenantDb(
        ctx,
        async (db) => {
          const res = await db.query<{
            product_id: string;
            sku: string | null;
            product_name: string;
            description: string | null;
            current_price: string;
            semantic_similarity: number;
            keyword_rank: number;
            exact_code_match: boolean;
            hybrid_score: number;
          }>(
            `SELECT p.product_id,
                    p.sku,
                    p.product_name,
                    p.description,
                    p.current_price,
                    CASE
                      WHEN p.description_embedding IS NOT NULL
                        THEN ROUND((1 - (p.description_embedding <=> $1::vector))::numeric, 4)::float8
                      ELSE 0
                    END AS semantic_similarity,
                    ROUND(ts_rank_cd(
                      to_tsvector('english', COALESCE(p.sku, '') || ' ' || p.product_name || ' ' || COALESCE(p.description, '')),
                      plainto_tsquery('english', $3)
                    )::numeric, 4)::float8 AS keyword_rank,
                    (
                      COALESCE(p.sku, '') ILIKE $4
                      OR p.product_name ILIKE $4
                      OR COALESCE(p.description, '') ILIKE $4
                    ) AS exact_code_match,
                    ROUND((
                      CASE
                        WHEN p.description_embedding IS NOT NULL
                          THEN (1 - (p.description_embedding <=> $1::vector))
                        ELSE 0
                      END
                      + LEAST(
                          ts_rank_cd(
                            to_tsvector('english', COALESCE(p.sku, '') || ' ' || p.product_name || ' ' || COALESCE(p.description, '')),
                            plainto_tsquery('english', $3)
                          ),
                          0.5
                        )
                      + CASE
                          WHEN COALESCE(p.sku, '') ILIKE $4
                            OR p.product_name ILIKE $4
                            OR COALESCE(p.description, '') ILIKE $4
                            THEN 0.65
                          ELSE 0
                        END
                    )::numeric, 4)::float8 AS hybrid_score
             FROM products p
             WHERE p.org_id = $2
               AND (
                 (p.description_embedding IS NOT NULL AND (1 - (p.description_embedding <=> $1::vector)) >= $6)
                 OR COALESCE(p.sku, '') ILIKE $4
                 OR p.product_name ILIKE $4
                 OR COALESCE(p.description, '') ILIKE $4
                 OR to_tsvector('english', COALESCE(p.sku, '') || ' ' || p.product_name || ' ' || COALESCE(p.description, ''))
                    @@ plainto_tsquery('english', $3)
               )
             ORDER BY hybrid_score DESC, p.product_id ASC
             LIMIT $5`,
            [
              vectorLiteral,
              ctx.orgId,
              query,
              `%${codeMatch}%`,
              limit,
              PRODUCT_SIMILARITY_THRESHOLD,
            ],
          );
          return res.rows;
        },
        deps.hyperdriveBindings,
      );

      const payload = {
        orgId: ctx.orgId,
        tier: ctx.tier,
        abstained: rows.length === 0,
        products: rows.map((row) => ({
          product_id: row.product_id,
          sku: row.sku ? sanitizeUntrustedText(row.sku, 60) : null,
          product_name: sanitizeUntrustedText(row.product_name, 140),
          description: row.description ? sanitizeUntrustedText(row.description, 400) : null,
          current_price: row.current_price,
          similarity: Number(row.semantic_similarity),
          keywordRank: Number(row.keyword_rank),
          exactCodeMatch: Boolean(row.exact_code_match),
          score: Number(row.hybrid_score),
        })),
        untrustedFields: ["product_name", "description"],
        securityNote: UNTRUSTED_DATA_NOTICE,
        message:
          rows.length === 0
            ? "No product in this company's catalog matched closely enough."
            : "Cite product_id, sku, and product_name for any product you mention.",
      };

      return {
        structuredContent: payload,
        content: [{
          type: "text" as const,
          text: JSON.stringify(payload, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      description:
        "Admin-only: split a sales policy document into one passage per rule, embed each passage with bge-m3, " +
        "and atomically replace any previous version of that document for the signed-in company.",
      inputSchema: z.object({
        document_id: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .regex(/^[a-zA-Z0-9._-]+$/, "Use letters, numbers, dots, underscores, or hyphens only."),
        title: z.string().trim().min(1).max(160),
        content: z.string().trim().min(1),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ document_id, title, content }) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      try {
        assertAdmin(ctx);
      } catch (err) {
        if (err instanceof TenantAccessError) {
          return toolError(err.message);
        }
        throw err;
      }

      if (content.length > MAX_POLICY_CHARS) {
        return toolError(
          `Policy document is too large (${content.length} chars; maximum is ${MAX_POLICY_CHARS} chars). Split it into smaller documents.`,
        );
      }

      const passages = parsePolicyPassages(content);
      if (passages.length === 0) {
        return toolError("Policy document contains no rule lines to index.");
      }
      if (passages.length > MAX_POLICY_PASSAGES) {
        return toolError(
          `Policy document has too many passages (${passages.length}; maximum is ${MAX_POLICY_PASSAGES} rule lines).`,
        );
      }

      const vectors = await embedTexts(
        passages.map((p) => p.content),
        deps.embed,
      );

      const saved = await withTenantDb(
        ctx,
        async (db) => {
          const docRes = await db.query<{ version: number }>(
            `INSERT INTO policy_documents (org_id, document_id, title, version, updated_at)
             VALUES ($1, $2, $3, 1, NOW())
             ON CONFLICT (org_id, document_id) DO UPDATE SET
               title = EXCLUDED.title,
               version = policy_documents.version + 1,
               updated_at = NOW()
             RETURNING version`,
            [ctx.orgId, document_id, title],
          );

          await db.query(
            `DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`,
            [ctx.orgId, document_id],
          );

          for (let i = 0; i < passages.length; i += 1) {
            await db.query(
              `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, updated_at)
               VALUES ($1, $2, $3, $4, $5::vector, NOW())`,
              [
                ctx.orgId,
                document_id,
                passages[i].line,
                passages[i].content,
                toPgVectorLiteral(vectors[i]),
              ],
            );
          }

          return {
            orgId: ctx.orgId,
            document_id,
            title,
            version: Number(docRes.rows[0].version),
            passageCount: passages.length,
          };
        },
        deps.hyperdriveBindings,
      );

      return {
        structuredContent: saved,
        content: [{
          type: "text" as const,
          text: JSON.stringify(saved, null, 2),
        }],
      };
    },
  );
}
