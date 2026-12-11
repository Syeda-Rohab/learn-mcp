import { env } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";
import type {
  DraftOrder,
  EventDeliveryMode,
  EventName,
  EventSubscriptionRecord,
  LastThresholdRecord,
  PushEventInboxItem,
  RateLimitResult,
} from "./userState";

export interface UserStateStubLike {
  checkAndRecordWrite(): Promise<RateLimitResult>;
  checkAndRecordSearch?(): Promise<RateLimitResult>;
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
  upsertEventSubscription?(input: {
    subscriptionId?: string;
    orgId: string;
    userId: string;
    eventNames: EventName[];
    mode: EventDeliveryMode;
    webhookUrl?: string;
    webhookSecret?: string;
  }): Promise<EventSubscriptionRecord>;
  listEventSubscriptions?(): Promise<EventSubscriptionRecord[]>;
  removeEventSubscription?(subscriptionId?: string): Promise<number>;
  hasDeliveredEvent?(eventId: string, subscriptionId: string): Promise<boolean>;
  recordEventDelivery?(input: {
    eventId: string;
    subscriptionId: string;
    name: EventName;
    cursor: string;
    timestamp: string;
    data: Record<string, unknown>;
    pushToInbox?: boolean;
    thresholdInfo?: { month: string; total: number; threshold: number };
  }): Promise<{ alreadyDelivered: boolean; thresholdAlreadySent: boolean }>;
  getPushEvents?(limit?: number): Promise<{
    events: PushEventInboxItem[];
    lastThresholdNotified: LastThresholdRecord | null;
  }>;
  getLastThresholdNotified?(): Promise<LastThresholdRecord | null>;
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

/**
 * Enforces per-user search rate limits (`60` AI/vector searches per minute) in `UserState` DO
 * to prevent Workers AI quota abuse or scraping bursts.
 */
export async function enforceSearchRateLimit(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  deps?: UserStateDeps,
) {
  const stub = getUserStateStub(ctx, deps);
  if (!stub.checkAndRecordSearch) {
    return null;
  }
  const result = await stub.checkAndRecordSearch();
  if (result.allowed) {
    return null;
  }

  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text:
          `Search rate limit exceeded: at most ${result.limit} searches per minute are allowed per user (${result.currentCount}/${result.limit} used). ` +
          `Try again in ${result.retryAfterSeconds} second(s) after ${result.retryAt}.`,
      },
    ],
  };
}
