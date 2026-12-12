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
import { queryTenant, withTenantDb, type HyperdriveBindings } from "./tenantRouter";

export interface InventoryCompanySettings {
  currency: string;
  defaultReorderThreshold: number;
  approvalRequiredOver: number;
}

export const DEFAULT_INVENTORY_SETTINGS: InventoryCompanySettings = {
  currency: "USD",
  defaultReorderThreshold: 15,
  approvalRequiredOver: 2500,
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
  hyperdriveBindings?: HyperdriveBindings;
  confirmationCodec?: DestructiveCodecBundle;
  auditSink?: AuditSink;
}

function getDeps(deps?: CompanyDeps): { authDb: D1Database; kv: KVNamespace } {
  const workerEnv = env as unknown as {
    learn_mcp_step_21_auth: D1Database;
    NOTES: KVNamespace;
  };
  return {
    authDb: deps?.authDb ?? workerEnv.learn_mcp_step_21_auth,
    kv: deps?.kv ?? workerEnv.NOTES,
  };
}

export async function loadCompanySettings(
  ctx: TenantContext,
  deps?: CompanyDeps,
): Promise<{ source: "kv-cache" | "database" | "default"; settings: InventoryCompanySettings }> {
  const { kv } = getDeps(deps);
  const cacheKey = tenantKey(ctx, "settings");
  const cached = await kv.get<InventoryCompanySettings>(cacheKey, "json");
  if (cached && typeof cached.defaultReorderThreshold === "number") {
    return { source: "kv-cache", settings: cached };
  }

  const rows = await queryTenant<{
    currency: string;
    default_reorder_threshold: number;
    approval_required_over: string | number;
  }>(
    ctx,
    `SELECT currency, default_reorder_threshold, approval_required_over
     FROM public.company_settings
     WHERE org_id = $1
     LIMIT 1`,
    [ctx.orgId],
    deps?.hyperdriveBindings,
  );

  const settings: InventoryCompanySettings = rows[0]
    ? {
        currency: rows[0].currency,
        defaultReorderThreshold: Number(rows[0].default_reorder_threshold),
        approvalRequiredOver: Number(rows[0].approval_required_over),
      }
    : DEFAULT_INVENTORY_SETTINGS;

  await kv.put(cacheKey, JSON.stringify(settings), { expirationTtl: 60 });
  return { source: rows[0] ? "database" : "default", settings };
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
        "List the companies you belong to and show which company and role are active for this connection.",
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
        structuredContent: {
          currentOrgId: ctx.orgId,
          currentRole: ctx.role,
          currentTier: ctx.tier,
          companies,
        },
        content: [{
          type: "text" as const,
          text: JSON.stringify(
            {
              currentOrgId: ctx.orgId,
              currentRole: ctx.role,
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
        "Get the signed-in company's inventory configuration from Workers KV cache or Neon (currency, default reorder threshold, and PO approval threshold).",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const ctx = await resolveCtx();
      const loaded = await loadCompanySettings(ctx, deps);
      return {
        structuredContent: { orgId: ctx.orgId, source: loaded.source, settings: loaded.settings },
        content: [{
          type: "text" as const,
          text: JSON.stringify({ orgId: ctx.orgId, source: loaded.source, settings: loaded.settings }, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      description:
        "Manager/Admin-only: update the signed-in company's currency, default reorder threshold, and manager PO approval dollar limit, and invalidate Workers KV settings cache.",
      inputSchema: z.object({
        currency: z.string().trim().min(3).max(10).transform((s) => s.toUpperCase()),
        defaultReorderThreshold: z.number().int().min(0).max(100000),
        approvalRequiredOver: z.number().min(0).max(100000000),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ currency, defaultReorderThreshold, approvalRequiredOver }) => {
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
      const updated = await withTenantDb(
        ctx,
        async (db) => {
          const res = await db.query<{
            currency: string;
            default_reorder_threshold: number;
            approval_required_over: string;
          }>(
            `INSERT INTO public.company_settings
               (org_id, currency, default_reorder_threshold, approval_required_over, updated_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (org_id) DO UPDATE SET
               currency = EXCLUDED.currency,
               default_reorder_threshold = EXCLUDED.default_reorder_threshold,
               approval_required_over = EXCLUDED.approval_required_over,
               updated_at = NOW()
             RETURNING currency, default_reorder_threshold, approval_required_over`,
            [ctx.orgId, currency, defaultReorderThreshold, approvalRequiredOver],
          );
          return res.rows[0];
        },
        deps?.hyperdriveBindings,
      );

      await kv.delete(tenantKey(ctx, "settings"));

      const settings: InventoryCompanySettings = {
        currency: updated.currency,
        defaultReorderThreshold: Number(updated.default_reorder_threshold),
        approvalRequiredOver: Number(updated.approval_required_over),
      };

      return {
        structuredContent: { orgId: ctx.orgId, settings },
        content: [{
          type: "text" as const,
          text: JSON.stringify({ orgId: ctx.orgId, settings }, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "invite_member",
    {
      description:
        "Manager/Admin-only: invite a staff or manager teammate by email to join the signed-in company.",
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
        "Manager/Admin-only: revoke a company member's access immediately. Irreversible: requires explicit confirmation typing the member's email.",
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
          .prepare(`SELECT COUNT(*) AS count FROM member WHERE organizationId = ? AND role = 'owner'`)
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
        summaryMessage: `Permanently revoke Stockroom Inventory access for "${memberEmail}".`,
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
          text: JSON.stringify({ removed: true, orgId: ctx.orgId, memberEmail }, null, 2),
        }],
      };
    },
  );
}
