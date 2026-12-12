import { env } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";
import type { DraftPurchaseOrder, RateLimitResult } from "./userState";

export interface UserStateStubLike {
  checkAndRecordWrite(): Promise<RateLimitResult>;
  getDraft(): Promise<DraftPurchaseOrder | null>;
  addToDraft(input: {
    supplierId?: string | null;
    supplierName?: string | null;
    productId: string;
    sku?: string;
    productName?: string;
    unitCost?: string;
    quantity: number;
    replaceQuantity?: boolean;
  }): Promise<DraftPurchaseOrder>;
  clearDraft(expectedDraftId?: string): Promise<boolean>;
}

export interface UserStateNamespaceLike {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): UserStateStubLike;
}

export interface UserStateDeps {
  userState?: UserStateNamespaceLike;
}

export function getUserStateStub(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  deps?: UserStateDeps,
): UserStateStubLike {
  const ns =
    deps?.userState ??
    (env as unknown as { USER_STATE: UserStateNamespaceLike }).USER_STATE;
  const objectName = tenantObjectName(ctx, "user");
  const id = ns.idFromName(objectName);
  return ns.get(id);
}

export async function enforceWriteRateLimit(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  deps?: UserStateDeps,
) {
  const stub = getUserStateStub(ctx, deps);
  const result = await stub.checkAndRecordWrite();
  if (result.allowed) {
    return null;
  }

  const msg = `Rate limit exceeded (${result.limit} writes/minute per user). Wait ${result.retryAfterSeconds}s and retry at ${result.retryAt}.`;
  return {
    isError: true as const,
    structuredContent: {
      error: "rate_limit_exceeded",
      limit: result.limit,
      retryAfterSeconds: result.retryAfterSeconds,
      retryAt: result.retryAt,
      message: msg,
    },
    content: [{ type: "text" as const, text: msg }],
  };
}
