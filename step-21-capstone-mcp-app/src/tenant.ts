export type TenantTier = "shared" | "enterprise";
export type TenantRole = "owner" | "admin" | "member";
export type TenantDbBinding = "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: TenantRole;
  tier: TenantTier;
  dbBinding: TenantDbBinding;
}

export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export class TenantAccessError extends Error {
  readonly status: number;

  constructor(message: string, status = 403) {
    super(message);
    this.name = "TenantAccessError";
    this.status = status;
  }
}

function assertSafeSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes(":") || /\s/.test(trimmed)) {
    throw new TenantAccessError(`Invalid ${label} for tenant key.`, 400);
  }
  return trimmed;
}

/**
 * Builds a tenant-scoped KV key (`org:<orgId>:<part1>:<part2>...`).
 * Rejects empty or delimiter-injected segments so one company can never collide with another.
 */
export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  const orgId = assertSafeSegment(ctx.orgId, "orgId");
  if (parts.length === 0) {
    throw new TenantAccessError("At least one key segment is required.", 400);
  }
  const safeParts = parts.map((part, index) =>
    assertSafeSegment(part, `key segment ${index}`),
  );
  return `org:${orgId}:${safeParts.join(":")}`;
}

/**
 * Builds a tenant-scoped Durable Object name (`org:<orgId>:user:<userId>` or `org:<orgId>`).
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "org" = "user",
): string {
  const orgId = assertSafeSegment(ctx.orgId, "orgId");
  if (scope === "org") {
    return `org:${orgId}`;
  }
  const userId = assertSafeSegment(ctx.userId, "userId");
  return `org:${orgId}:user:${userId}`;
}

/**
 * Wraps the verified tenant identity for background jobs, queues, Workflows, tasks, and events.
 */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  requestId: string = crypto.randomUUID(),
): TenantEnvelope {
  return {
    orgId: assertSafeSegment(ctx.orgId, "orgId"),
    userId: assertSafeSegment(ctx.userId, "userId"),
    requestId: assertSafeSegment(requestId, "requestId"),
  };
}

export function normalizeRole(rawRole: string | null | undefined): TenantRole {
  const role = String(rawRole ?? "").toLowerCase();
  if (role === "owner") return "owner";
  if (role === "admin" || role === "manager") return "admin";
  return "member";
}

export function assertAdmin(ctx: TenantContext): void {
  if (ctx.role !== "owner" && ctx.role !== "admin") {
    throw new TenantAccessError(
      "403 Forbidden: admin or owner role required for this action.",
      403,
    );
  }
}

export interface ResolveTenantOptions {
  userId: string;
  tokenOrgId?: string;
  authDb: D1Database;
  resolveTier?: (
    orgId: string,
  ) => Promise<{ tier: TenantTier; dbBinding: TenantDbBinding } | null>;
}

/**
 * Resolves `{ orgId, userId, role, tier, dbBinding }` once per request from verified claims
 * and re-checks current membership and role against D1 on every request.
 */
export async function resolveTenantContext(
  options: ResolveTenantOptions,
): Promise<TenantContext> {
  const userId = options.userId.trim();
  if (!userId) {
    throw new TenantAccessError("Authenticated user ID missing.", 401);
  }

  let row: { orgId: string; role: string } | null = null;

  if (options.tokenOrgId && options.tokenOrgId.trim()) {
    const requestedOrgId = options.tokenOrgId.trim();
    row = await options.authDb
      .prepare(
        `SELECT o.id AS orgId, m.role AS role
         FROM organization o
         INNER JOIN member m ON m.organizationId = o.id
         WHERE m.userId = ? AND o.id = ?`,
      )
      .bind(userId, requestedOrgId)
      .first<{ orgId: string; role: string }>();
  } else {
    // Default to the user's personal organization when the token carries no explicit org claim,
    // falling back to their earliest active membership if they joined another organization.
    row = await options.authDb
      .prepare(
        `SELECT o.id AS orgId, m.role AS role
         FROM organization o
         INNER JOIN member m ON m.organizationId = o.id
         WHERE m.userId = ?
         ORDER BY CASE WHEN o.slug = ? THEN 0 ELSE 1 END, m.createdAt ASC
         LIMIT 1`,
      )
      .bind(userId, `user-${userId}`)
      .first<{ orgId: string; role: string }>();
  }

  if (!row) {
    throw new TenantAccessError(
      "Access denied: user is not an active member of this company.",
      403,
    );
  }

  const tierInfo = options.resolveTier
    ? await options.resolveTier(row.orgId)
    : null;

  const tier: TenantTier = tierInfo?.tier ?? "shared";
  const dbBinding: TenantDbBinding =
    tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE";

  return {
    orgId: row.orgId,
    userId,
    role: normalizeRole(row.role),
    tier,
    dbBinding,
  };
}
