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
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  SHARED_DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
}

export interface TenantTierResolution {
  tier: TenantTier;
  dbBinding: TenantDbBinding;
}

export function resolveHyperdriveConnectionString(
  ctx: Pick<TenantContext, "tier" | "dbBinding">,
  bindings: HyperdriveBindings = env as unknown as HyperdriveBindings,
): string {
  const workerEnv = env as unknown as Partial<HyperdriveBindings>;
  if (ctx.tier === "enterprise" || ctx.dbBinding === "HYPERDRIVE_ENTERPRISE") {
    const enterpriseConn =
      bindings.HYPERDRIVE_ENTERPRISE?.connectionString ??
      bindings.ENTERPRISE_DATABASE_URL ??
      workerEnv.ENTERPRISE_DATABASE_URL;
    if (!enterpriseConn) {
      throw new TenantAccessError(
        "Enterprise tenant database binding (HYPERDRIVE_ENTERPRISE / ENTERPRISE_DATABASE_URL) is not configured.",
        503,
      );
    }
    return enterpriseConn;
  }

  const sharedConn =
    bindings.HYPERDRIVE?.connectionString ??
    bindings.SHARED_DATABASE_URL ??
    workerEnv.SHARED_DATABASE_URL;
  if (!sharedConn) {
    throw new TenantAccessError(
      "Shared tenant database binding (HYPERDRIVE / SHARED_DATABASE_URL) is not configured.",
      503,
    );
  }
  return sharedConn;
}

/**
 * Resolves a tenant's isolation tier from KV cache or `public.tenants` on the shared database,
 * defaulting to `{ tier: "shared", dbBinding: "HYPERDRIVE" }`.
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
  if (cached && (cached.tier === "shared" || cached.tier === "enterprise")) {
    return cached;
  }

  const conn =
    deps.sharedHyperdrive?.connectionString ??
    deps.sharedConnectionString ??
    deps.hyperdriveBindings?.HYPERDRIVE?.connectionString ??
    deps.hyperdriveBindings?.SHARED_DATABASE_URL;
  if (!conn) {
    return { tier: "shared", dbBinding: "HYPERDRIVE" };
  }

  const db = new Client({ connectionString: conn });
  let resolved: TenantTierResolution = { tier: "shared", dbBinding: "HYPERDRIVE" };

  try {
    await db.connect();
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.current_org_id', $1, true)", [orgId]);
    const res = await db.query<{ tier: string; db_binding: string }>(
      "SELECT tier, db_binding FROM public.tenants WHERE org_id = $1 LIMIT 1",
      [orgId],
    );
    await db.query("COMMIT");

    const row = res.rows[0];
    if (row?.tier === "enterprise" && row?.db_binding === "HYPERDRIVE_ENTERPRISE") {
      resolved = { tier: "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE" };
    }
  } catch {
    await db.query("ROLLBACK").catch(() => {});
  } finally {
    await db.end().catch(() => {});
  }

  await deps.kv.put(cacheKey, JSON.stringify(resolved), { expirationTtl: 60 });
  return resolved;
}

/**
 * Routes a tenant query to the shared or dedicated Hyperdrive pool and sets
 * `app.current_org_id` locally for a single transaction so pooled connections never leak.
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
      const connectionString = resolveHyperdriveConnectionString(ctx, bindings);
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

export async function queryTenant<T>(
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

/**
 * Narrow webhook owner lookup via SECURITY DEFINER SQL function
 * (`public.lookup_checkout_session_org`) without disabling RLS on business tables.
 */
export async function lookupCheckoutSessionOwner(
  sessionId: string,
  bindings: HyperdriveBindings = env as unknown as HyperdriveBindings,
): Promise<{ orgId: string; requestedPlanId: string } | null> {
  const candidates = [
    bindings.HYPERDRIVE?.connectionString ?? bindings.SHARED_DATABASE_URL,
    bindings.HYPERDRIVE_ENTERPRISE?.connectionString ?? bindings.ENTERPRISE_DATABASE_URL,
  ].filter((v): v is string => typeof v === "string" && v.length > 0);

  for (const conn of candidates) {
    const db = new Client({ connectionString: conn });
    try {
      await db.connect();
      const res = await db.query<{ org_id: string; requested_plan_id: string }>(
        `SELECT org_id, requested_plan_id FROM public.lookup_checkout_session_org($1)`,
        [sessionId],
      );
      if (res.rows[0]?.org_id) {
        return {
          orgId: res.rows[0].org_id,
          requestedPlanId: res.rows[0].requested_plan_id,
        };
      }
    } catch {
      // Try next configured database target if present.
    } finally {
      await db.end().catch(() => {});
    }
  }
  return null;
}

/**
 * Narrow webhook subscription lookup via SECURITY DEFINER SQL function
 * (`public.lookup_subscription_org`) without relying on untrusted webhook metadata.
 */
export async function lookupSubscriptionOwner(
  subscriptionId: string,
  bindings: HyperdriveBindings = env as unknown as HyperdriveBindings,
): Promise<{ orgId: string; planId: string } | null> {
  const candidates = [
    bindings.HYPERDRIVE?.connectionString ?? bindings.SHARED_DATABASE_URL,
    bindings.HYPERDRIVE_ENTERPRISE?.connectionString ?? bindings.ENTERPRISE_DATABASE_URL,
  ].filter((v): v is string => typeof v === "string" && v.length > 0);

  for (const conn of candidates) {
    const db = new Client({ connectionString: conn });
    try {
      await db.connect();
      const res = await db.query<{ org_id: string; plan_id: string }>(
        `SELECT org_id, plan_id FROM public.lookup_subscription_org($1)`,
        [subscriptionId],
      );
      if (res.rows[0]?.org_id) {
        return {
          orgId: res.rows[0].org_id,
          planId: res.rows[0].plan_id,
        };
      }
    } catch {
      // Try next configured database target if present.
    } finally {
      await db.end().catch(() => {});
    }
  }
  return null;
}
