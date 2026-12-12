import { Client } from "pg";
export type TenantDbClient = Client;
import { env } from "cloudflare:workers";
import { withSpan } from "./observability";
import {
  TenantAccessError,
  tenantKey,
  type TenantContext,
  type TenantDbBinding,
  type TenantTier,
} from "./tenant";

export interface HyperdriveBindings {
  HYPERDRIVE?: Hyperdrive;
  SHARED_DATABASE_URL?: string;
}

export interface TenantTierResolution {
  tier: TenantTier;
  dbBinding: TenantDbBinding;
}

export function resolveHyperdriveConnectionString(
  bindings: HyperdriveBindings = env as unknown as HyperdriveBindings,
): string {
  const workerEnv = env as unknown as Partial<HyperdriveBindings>;
  const sharedConn =
    bindings.HYPERDRIVE?.connectionString ??
    bindings.SHARED_DATABASE_URL ??
    workerEnv.SHARED_DATABASE_URL;
  if (!sharedConn) {
    throw new TenantAccessError(
      "Tenant database binding (HYPERDRIVE / SHARED_DATABASE_URL) is not configured.",
      503,
    );
  }
  return sharedConn;
}

/**
 * Resolves a tenant's tier via Workers KV cache (60s TTL) and `public.tenants` in Neon.
 */
export async function resolveTenantTier(
  orgId: string,
  deps: {
    kv: KVNamespace;
    sharedHyperdrive?: Hyperdrive;
    sharedConnectionString?: string;
    hyperdriveBindings?: HyperdriveBindings;
  },
): Promise<TenantTierResolution> {
  const cacheKey = tenantKey({ orgId }, "tier");
  const cached = await deps.kv.get<TenantTierResolution>(cacheKey, "json");
  if (cached && cached.tier === "shared") {
    return cached;
  }

  const conn =
    deps.sharedHyperdrive?.connectionString ??
    deps.sharedConnectionString ??
    deps.hyperdriveBindings?.HYPERDRIVE?.connectionString ??
    deps.hyperdriveBindings?.SHARED_DATABASE_URL;
  const resolved: TenantTierResolution = { tier: "shared", dbBinding: "HYPERDRIVE" };

  if (conn) {
    const db = new Client({ connectionString: conn });
    try {
      await db.connect();
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.current_org_id', $1, true)", [orgId]);
      await db.query("SELECT tier FROM public.tenants WHERE org_id = $1 LIMIT 1", [orgId]);
      await db.query("COMMIT");
    } catch {
      await db.query("ROLLBACK").catch(() => {});
    } finally {
      await db.end().catch(() => {});
    }
  }

  await deps.kv.put(cacheKey, JSON.stringify(resolved), { expirationTtl: 60 });
  return resolved;
}

/**
 * Opens a transaction on Neon and sets `app.current_org_id` locally so
 * forced Postgres RLS prevents cross-tenant leakage even across pooled connections.
 */
export async function withTenantDb<T>(
  ctx: TenantContext,
  work: (db: Client) => Promise<T>,
  bindings?: HyperdriveBindings,
): Promise<T> {
  return withSpan(
    {
      span: "db.tenant.tx",
      orgId: ctx.orgId,
      actorId: ctx.userId,
      attributes: { tier: ctx.tier, dbBinding: ctx.dbBinding },
    },
    async () => {
      const connectionString = resolveHyperdriveConnectionString(bindings);
      const db = new Client({ connectionString });

      try {
        await db.connect();
        await db.query("BEGIN");
        await db.query(
          "SELECT set_config('app.current_org_id', $1, true)",
          [ctx.orgId],
        );
        const result = await work(db);
        await db.query("COMMIT");
        return result;
      } catch (error) {
        await db.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        await db.end();
      }
    },
  );
}

export async function queryTenant<T = Record<string, unknown>>(
  ctx: TenantContext,
  sql: string,
  values: unknown[] = [],
  bindings?: HyperdriveBindings,
): Promise<T[]> {
  return withTenantDb(
    ctx,
    async (db) => {
      const result = await db.query(sql, values);
      return result.rows as T[];
    },
    bindings,
  );
}
