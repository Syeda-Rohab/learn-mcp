import { env } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";
import type { DraftOrder, RateLimitResult } from "./userState";

export interface UserStateStubLike {
  checkAndRecordWrite(): Promise<RateLimitResult>;
  getDraft(): Promise<DraftOrder | null>;
  addToDraft(input: {
    customerId?: string | null;
    customerName?: string | null;
    productId: string;
    productName?: string;
    unitPrice?: string;
    quantity: number;
    replaceQuantity?: boolean;
  }): Promise<DraftOrder>;
  clearDraft(expectedDraftId?: string): Promise<boolean>;
}

export interface UserStateNamespaceLike {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): UserStateStubLike;
}

export interface UserStateDeps {
  userState?: UserStateNamespaceLike;
}

/**
 * Resolves the signed-in caller's `UserState` Durable Object strictly from
 * verified `(orgId, userId)` claims (`org:<orgId>:user:<userId>`), never tool input.
 */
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

/**
 * Enforces the strongly consistent 20-writes/minute limit inside the user's `UserState` object.
 * Returns a recoverable MCP tool error telling the model when to retry if exceeded.
 */
export async function enforceWriteRateLimit(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  deps?: UserStateDeps,
) {
  const stub = getUserStateStub(ctx, deps);
  const result = await stub.checkAndRecordWrite();
  if (result.allowed) {
    return null;
  }

  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text:
          `Rate limit exceeded: at most ${result.limit} write-tool calls per minute are allowed per user (${result.currentCount}/${result.limit} used). ` +
          `Try again in ${result.retryAfterSeconds} second(s) after ${result.retryAt}. Do not retry before then.`,
      },
    ],
  };
}
