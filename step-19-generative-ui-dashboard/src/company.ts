import * as z from "zod/v4";
import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { enforceWriteRateLimit, type UserStateDeps } from "./rateLimit";
import {
  createDestructiveStateCodec,
  emitAuditLog,
  enforceDestructiveConfirmation,
  type AuditSink,
  type DestructiveCodecBundle,
} from "./security";
import {
  assertAdmin,
  TenantAccessError,
  tenantKey,
  type TenantContext,
} from "./tenant";
import { queryTenant, withTenantDb } from "./tenantRouter";
import { DEFAULT_PLAYBOOK, type CompanyPlaybookData } from "./skills";

export interface CompanySettings {
  currency: string;
  fiscalYearStart: number;
  salesThreshold: number;
}

const DEFAULT_SETTINGS: CompanySettings = {
  currency: DEFAULT_PLAYBOOK.currency,
  fiscalYearStart: DEFAULT_PLAYBOOK.fiscalYearStart,
  salesThreshold: DEFAULT_PLAYBOOK.salesThreshold,
};

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{
      type: "text" as const,
      text: message,
    }],
  };
}

export interface CompanyDeps extends UserStateDeps {
  authDb?: D1Database;
  kv?: KVNamespace;
  confirmationCodec?: DestructiveCodecBundle;
  auditSink?: AuditSink;
}

function getDeps(deps?: CompanyDeps): { authDb: D1Database; kv: KVNamespace } {
  const workerEnv = env as unknown as {
    learn_mcp_step_19_auth: D1Database;
    NOTES: KVNamespace;
  };
  return {
    authDb: deps?.authDb ?? workerEnv.learn_mcp_step_19_auth,
    kv: deps?.kv ?? workerEnv.NOTES,
  };
}

export function registerCompanyTools(
  server: McpServer,
  resolveCtx: () => Promise<TenantContext>,
  deps?: CompanyDeps,
) {
  server.registerTool(
    "list_my_companies",
    {
      description:
        "List the companies you belong to and show which company is active for this connection. To work in a different company, disconnect and reconnect in your client.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const ctx = await resolveCtx();
      const { authDb } = getDeps(deps);
      const rows = await authDb
        .prepare(
          `SELECT o.id AS orgId, o.name AS name, o.slug AS slug, m.role AS role
           FROM organization o
           INNER JOIN member m ON m.organizationId = o.id
           WHERE m.userId = ?
           ORDER BY o.name ASC`,
        )
        .bind(ctx.userId)
        .all<{ orgId: string; name: string; slug: string; role: string }>();

      const companies = (rows.results ?? []).map((row) => ({
        ...row,
        isCurrent: row.orgId === ctx.orgId,
      }));

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(
            {
              currentOrgId: ctx.orgId,
              currentRole: ctx.role,
              currentTier: ctx.tier,
              switchingNote:
                "A token speaks for one company only. Reconnect this MCP connector to switch companies.",
              companies,
            },
            null,
            2,
          ),
        }],
      };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      description:
        "Get the signed-in company's settings (currency, fiscal year start month, sales threshold, and playbook settings).",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const ctx = await resolveCtx();
      const { kv } = getDeps(deps);
      const cacheKey = tenantKey(ctx, "settings");
      const cached = await kv.get<CompanySettings>(cacheKey, "json");
      if (cached) {
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify(
              { orgId: ctx.orgId, source: "kv-cache", settings: cached },
              null,
              2,
            ),
          }],
        };
      }

      const rows = await queryTenant<{
        currency: string;
        fiscal_year_start: number;
        sales_threshold: string | number;
      }>(
        ctx,
        `SELECT currency, fiscal_year_start, sales_threshold
         FROM company_settings
         WHERE org_id = $1`,
        [ctx.orgId],
      );

      const settings: CompanySettings = rows[0]
        ? {
            currency: rows[0].currency,
            fiscalYearStart: Number(rows[0].fiscal_year_start),
            salesThreshold: Number(rows[0].sales_threshold),
          }
        : DEFAULT_SETTINGS;

      await kv.put(cacheKey, JSON.stringify(settings), { expirationTtl: 60 });

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(
            { orgId: ctx.orgId, source: rows[0] ? "database" : "default", settings },
            null,
            2,
          ),
        }],
      };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      description:
        "Admin-only: update the signed-in company's currency, fiscal year start month (1-12), and sales threshold.",
      inputSchema: z.object({
        currency: z.string().trim().min(3).max(10).transform((s) => s.toUpperCase()),
        fiscalYearStart: z.number().int().min(1).max(12),
        salesThreshold: z.number().min(0).max(1000000000),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ currency, fiscalYearStart, salesThreshold }) => {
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

      const { kv } = getDeps(deps);
      const updated = await withTenantDb(ctx, async (db) => {
        const res = await db.query<{
          currency: string;
          fiscal_year_start: number;
          sales_threshold: string;
        }>(
          `INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT (org_id) DO UPDATE SET
             currency = EXCLUDED.currency,
             fiscal_year_start = EXCLUDED.fiscal_year_start,
             sales_threshold = EXCLUDED.sales_threshold,
             updated_at = NOW()
           RETURNING currency, fiscal_year_start, sales_threshold`,
          [ctx.orgId, currency, fiscalYearStart, salesThreshold],
        );
        return res.rows[0];
      });

      await Promise.all([
        kv.delete(tenantKey(ctx, "settings")),
        kv.delete(tenantKey(ctx, "playbook")),
      ]);

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(
            {
              orgId: ctx.orgId,
              settings: {
                currency: updated.currency,
                fiscalYearStart: Number(updated.fiscal_year_start),
                salesThreshold: Number(updated.sales_threshold),
              },
            },
            null,
            2,
          ),
        }],
      };
    },
  );

  server.registerTool(
    "update_company_playbook",
    {
      description:
        "Admin-only: update the signed-in company's playbook data in Neon (sales threshold, currency, target note, product terms, and sign-off steps). " +
        "Updates the caller's own company only and invalidates the private company-playbook skill digest so clients re-approve changes.",
      inputSchema: z.object({
        currency: z.string().trim().min(3).max(10).transform((s) => s.toUpperCase()),
        salesThreshold: z.number().min(0).max(1000000000),
        salesTargetNote: z.string().trim().min(5).max(300),
        productTerms: z.string().trim().min(5).max(500),
        signoffSteps: z.string().trim().min(5).max(500),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ currency, salesThreshold, salesTargetNote, productTerms, signoffSteps }) => {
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

      const { kv } = getDeps(deps);
      const saved = await withTenantDb(ctx, async (db) => {
        const res = await db.query<{
          currency: string;
          fiscal_year_start: number;
          sales_threshold: string;
          sales_target_note: string;
          product_terms: string;
          signoff_steps: string;
        }>(
          `INSERT INTO company_settings
             (org_id, currency, sales_threshold, sales_target_note, product_terms, signoff_steps, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, NOW())
           ON CONFLICT (org_id) DO UPDATE SET
             currency = EXCLUDED.currency,
             sales_threshold = EXCLUDED.sales_threshold,
             sales_target_note = EXCLUDED.sales_target_note,
             product_terms = EXCLUDED.product_terms,
             signoff_steps = EXCLUDED.signoff_steps,
             updated_at = NOW()
           RETURNING currency, fiscal_year_start, sales_threshold,
                     sales_target_note, product_terms, signoff_steps`,
          [ctx.orgId, currency, salesThreshold, salesTargetNote, productTerms, signoffSteps],
        );
        return res.rows[0];
      });

      await Promise.all([
        kv.delete(tenantKey(ctx, "settings")),
        kv.delete(tenantKey(ctx, "playbook")),
      ]);

      const playbook: CompanyPlaybookData = {
        currency: saved.currency,
        fiscalYearStart: Number(saved.fiscal_year_start),
        salesThreshold: Number(saved.sales_threshold),
        salesTargetNote: saved.sales_target_note,
        productTerms: saved.product_terms,
        signoffSteps: saved.signoff_steps,
      };

      const result = {
        updated: true,
        orgId: ctx.orgId,
        playbook,
      };

      return {
        structuredContent: result,
        content: [{
          type: "text" as const,
          text: JSON.stringify(result, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "invite_member",
    {
      description:
        "Admin-only: create a pending invitation for a teammate by email to join the signed-in company.",
      inputSchema: z.object({
        email: z.string().trim().email().transform((s) => s.toLowerCase()),
        role: z.enum(["admin", "member"]).default("member"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ email, role }) => {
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

      const { authDb } = getDeps(deps);
      const existingMember = await authDb
        .prepare(
          `SELECT m.id
           FROM member m
           INNER JOIN user u ON u.id = m.userId
           WHERE m.organizationId = ? AND LOWER(u.email) = ?`,
        )
        .bind(ctx.orgId, email)
        .first<{ id: string }>();

      if (existingMember) {
        return toolError("This user is already a member of the company.");
      }

      const invitationId = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

      await authDb
        .prepare(
          `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, inviterId)
           VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .bind(invitationId, ctx.orgId, email, role, expiresAt, ctx.userId)
        .run();

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(
            {
              invitationId,
              orgId: ctx.orgId,
              email,
              role,
              expiresAt,
              acceptPath: `/accept-invite?id=${invitationId}`,
              note: "No email is sent; share the accept path with the invitee after they sign in with a verified matching email.",
            },
            null,
            2,
          ),
        }],
      };
    },
  );

  server.registerTool(
    "remove_member",
    {
      description:
        "Admin-only: remove a member from the signed-in company by email so they lose access on their next call. " +
        "Irreversible membership revocation: requires explicit confirmation typing the member's email.",
      inputSchema: z.object({
        memberEmail: z.string().trim().email().max(200).transform((s) => s.toLowerCase()),
        confirm_token: z.string().trim().min(1).max(2000).optional(),
        confirm_phrase: z.string().trim().min(1).max(200).optional(),
        use_elicitation: z.boolean().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async ({ memberEmail, confirm_token, confirm_phrase, use_elicitation }, extra) => {
      const started = Date.now();
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      try {
        assertAdmin(ctx);
      } catch (err) {
        if (err instanceof TenantAccessError) {
          emitAuditLog(
            { orgId: ctx.orgId, actorId: ctx.userId, actorType: "user", role: ctx.role, tool: "remove_member", outcome: "denied", durationMs: Date.now() - started, requestId: crypto.randomUUID(), reason: "Admin role required" },
            deps?.auditSink,
          );
          return toolError(err.message);
        }
        throw err;
      }

      const { authDb } = getDeps(deps);
      const target = await authDb
        .prepare(
          `SELECT m.id AS memberId, m.userId AS userId, m.role AS role
           FROM member m
           INNER JOIN user u ON u.id = m.userId
           WHERE m.organizationId = ? AND LOWER(u.email) = ?`,
        )
        .bind(ctx.orgId, memberEmail)
        .first<{ memberId: string; userId: string; role: string }>();

      if (!target) {
        return toolError("Member not found.");
      }
      if (target.userId === ctx.userId) {
        return toolError("You cannot remove yourself from the company.");
      }
      if (target.role === "owner") {
        const owners = await authDb
          .prepare(
            `SELECT COUNT(*) AS count FROM member WHERE organizationId = ? AND role = 'owner'`,
          )
          .bind(ctx.orgId)
          .first<{ count: number }>();
        if ((owners?.count ?? 0) <= 1) {
          return toolError("Cannot remove the last owner of the company.");
        }
      }

      const codec = deps?.confirmationCodec ?? createDestructiveStateCodec();
      const gate = await enforceDestructiveConfirmation({
        ctx,
        codec,
        toolName: "remove_member",
        args: { memberEmail },
        expectedPhrase: memberEmail,
        summaryMessage: `Permanently revoke company membership for "${memberEmail}". Pending background jobs owned by this user will stop.`,
        confirmToken: confirm_token,
        confirmPhrase: confirm_phrase,
        useElicitation: use_elicitation,
        mcpReq: (extra as { mcpReq?: { requestState?: <T>() => T | undefined; inputResponses?: Record<string, unknown> } } | undefined)?.mcpReq,
      });

      if (!gate.confirmed) {
        const isErr = "isError" in gate.response && gate.response.isError === true;
        emitAuditLog(
          { orgId: ctx.orgId, actorId: ctx.userId, actorType: "user", role: ctx.role, tool: "remove_member", outcome: isErr ? "denied" : "confirmation_required", durationMs: Date.now() - started, requestId: crypto.randomUUID() },
          deps?.auditSink,
        );
        return gate.response as ReturnType<typeof toolError>;
      }

      await authDb
        .prepare(`DELETE FROM member WHERE id = ? AND organizationId = ?`)
        .bind(target.memberId, ctx.orgId)
        .run();

      emitAuditLog(
        { orgId: ctx.orgId, actorId: ctx.userId, actorType: "user", role: ctx.role, tool: "remove_member", outcome: "allowed", durationMs: Date.now() - started, requestId: crypto.randomUUID() },
        deps?.auditSink,
      );

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(
            { removed: true, orgId: ctx.orgId, memberEmail },
            null,
            2,
          ),
        }],
      };
    },
  );
}
