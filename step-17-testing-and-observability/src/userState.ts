import { DurableObject } from "cloudflare:workers";

export const MAX_WRITES_PER_MINUTE = 20;
export const MAX_SEARCHES_PER_MINUTE = 60;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

const RATE_LIMIT_KEY = "rateLimitTimestamps";
const SEARCH_LIMIT_KEY = "searchRateLimitTimestamps";
const DRAFT_KEY = "draftOrder";
const EVENT_SUBSCRIPTIONS_KEY = "eventSubscriptions";
const EVENT_DELIVERED_IDS_KEY = "deliveredEventIds";
const EVENT_PUSH_INBOX_KEY = "pushInbox";
const LAST_THRESHOLD_KEY = "lastThresholdNotified";
const MAX_DELIVERED_IDS = 500;
const MAX_PUSH_INBOX = 100;

export type EventName = "order.created" | "sales.threshold_reached";
export type EventDeliveryMode = "poll" | "push" | "webhook";

export interface EventSubscriptionRecord {
  subscriptionId: string;
  orgId: string;
  userId: string;
  eventNames: EventName[];
  mode: EventDeliveryMode;
  webhookUrl?: string;
  webhookSecret?: string;
  lastCursor?: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LastThresholdRecord {
  month: string;
  total: number;
  threshold: number;
  eventId: string;
  notifiedAt: string;
}

export interface PushEventInboxItem {
  eventId: string;
  subscriptionId: string;
  name: EventName;
  cursor: string;
  timestamp: string;
  data: Record<string, unknown>;
  deliveredAt: string;
}

export interface DraftOrderItem {
  productId: string;
  productName?: string;
  unitPrice?: string;
  quantity: number;
}

export interface DraftOrder {
  draftId: string;
  customerId: string | null;
  customerName?: string | null;
  items: DraftOrderItem[];
  updatedAt: string;
  expiresAt: string;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  currentCount: number;
  remaining: number;
  retryAfterSeconds: number;
  retryAt: string;
}

export interface UserStateTxnKv {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
}

export interface UserStateBackend {
  transaction<T>(fn: (kv: UserStateTxnKv) => Promise<T>): Promise<T>;
  setAlarm(scheduledTimeMs: number): Promise<void>;
  deleteAlarm(): Promise<void>;
  now?: () => number;
}

/**
 * Pure per-user state engine shared between the SQLite-backed Cloudflare Durable Object
 * (`UserState`) and Node-based concurrency/alarm tests.
 */
export class UserStateCore {
  private readonly now: () => number;

  constructor(private readonly backend: UserStateBackend) {
    this.now = backend.now ?? (() => Date.now());
  }

  async checkAndRecordWrite(): Promise<RateLimitResult> {
    const now = this.now();
    const cutoff = now - RATE_LIMIT_WINDOW_MS;

    return this.backend.transaction(async (kv) => {
      const existing = (await kv.get<number[]>(RATE_LIMIT_KEY)) ?? [];
      const recent = existing.filter((ts) => ts > cutoff);

      if (recent.length >= MAX_WRITES_PER_MINUTE) {
        const oldest = recent[0];
        const retryAtMs = oldest + RATE_LIMIT_WINDOW_MS;
        const retryAfterSeconds = Math.max(1, Math.ceil((retryAtMs - now) / 1000));
        await kv.put(RATE_LIMIT_KEY, recent);
        return {
          allowed: false,
          limit: MAX_WRITES_PER_MINUTE,
          currentCount: recent.length,
          remaining: 0,
          retryAfterSeconds,
          retryAt: new Date(retryAtMs).toISOString(),
        };
      }

      recent.push(now);
      await kv.put(RATE_LIMIT_KEY, recent);
      return {
        allowed: true,
        limit: MAX_WRITES_PER_MINUTE,
        currentCount: recent.length,
        remaining: Math.max(0, MAX_WRITES_PER_MINUTE - recent.length),
        retryAfterSeconds: 0,
        retryAt: new Date(now).toISOString(),
      };
    });
  }

  async checkAndRecordSearch(): Promise<RateLimitResult> {
    const now = this.now();
    const cutoff = now - RATE_LIMIT_WINDOW_MS;

    return this.backend.transaction(async (kv) => {
      const existing = (await kv.get<number[]>(SEARCH_LIMIT_KEY)) ?? [];
      const recent = existing.filter((ts) => ts > cutoff);

      if (recent.length >= MAX_SEARCHES_PER_MINUTE) {
        const oldest = recent[0];
        const retryAtMs = oldest + RATE_LIMIT_WINDOW_MS;
        const retryAfterSeconds = Math.max(1, Math.ceil((retryAtMs - now) / 1000));
        await kv.put(SEARCH_LIMIT_KEY, recent);
        return {
          allowed: false,
          limit: MAX_SEARCHES_PER_MINUTE,
          currentCount: recent.length,
          remaining: 0,
          retryAfterSeconds,
          retryAt: new Date(retryAtMs).toISOString(),
        };
      }

      recent.push(now);
      await kv.put(SEARCH_LIMIT_KEY, recent);
      return {
        allowed: true,
        limit: MAX_SEARCHES_PER_MINUTE,
        currentCount: recent.length,
        remaining: Math.max(0, MAX_SEARCHES_PER_MINUTE - recent.length),
        retryAfterSeconds: 0,
        retryAt: new Date(now).toISOString(),
      };
    });
  }

  async getDraft(): Promise<DraftOrder | null> {
    const now = this.now();
    const expired = await this.backend.transaction(async (kv) => {
      const draft = await kv.get<DraftOrder>(DRAFT_KEY);
      if (!draft) {
        return { draft: null as DraftOrder | null, wasExpired: false };
      }
      if (Date.parse(draft.expiresAt) <= now) {
        await kv.delete(DRAFT_KEY);
        return { draft: null as DraftOrder | null, wasExpired: true };
      }
      return { draft, wasExpired: false };
    });

    if (expired.wasExpired) {
      await this.backend.deleteAlarm();
    }
    return expired.draft;
  }

  async addToDraft(input: {
    customerId?: string | null;
    customerName?: string | null;
    productId: string;
    productName?: string;
    unitPrice?: string;
    quantity: number;
    replaceQuantity?: boolean;
  }): Promise<DraftOrder> {
    const now = this.now();
    const expiresAtMs = now + DRAFT_TTL_MS;
    const nowIso = new Date(now).toISOString();
    const expiresAtIso = new Date(expiresAtMs).toISOString();

    const updated = await this.backend.transaction(async (kv) => {
      const current = await kv.get<DraftOrder>(DRAFT_KEY);
      const active =
        current && Date.parse(current.expiresAt) > now ? current : null;

      const draft: DraftOrder = active
        ? {
            draftId: active.draftId,
            customerId: input.customerId !== undefined ? input.customerId : active.customerId,
            customerName:
              input.customerName !== undefined ? input.customerName : active.customerName,
            items: active.items.map((item) => ({ ...item })),
            updatedAt: nowIso,
            expiresAt: expiresAtIso,
          }
        : {
            draftId: crypto.randomUUID(),
            customerId: input.customerId ?? null,
            customerName: input.customerName ?? null,
            items: [],
            updatedAt: nowIso,
            expiresAt: expiresAtIso,
          };

      const existingItem = draft.items.find((item) => item.productId === input.productId);
      if (existingItem) {
        existingItem.quantity = input.replaceQuantity
          ? input.quantity
          : Math.min(10000, existingItem.quantity + input.quantity);
        if (input.productName) existingItem.productName = input.productName;
        if (input.unitPrice) existingItem.unitPrice = input.unitPrice;
      } else {
        draft.items.push({
          productId: input.productId,
          productName: input.productName,
          unitPrice: input.unitPrice,
          quantity: input.quantity,
        });
      }

      await kv.put(DRAFT_KEY, draft);
      return draft;
    });

    await this.backend.setAlarm(expiresAtMs);
    return updated;
  }

  async clearDraft(expectedDraftId?: string): Promise<boolean> {
    const cleared = await this.backend.transaction(async (kv) => {
      const existing = await kv.get<DraftOrder>(DRAFT_KEY);
      if (!existing) {
        return false;
      }
      if (expectedDraftId && existing.draftId !== expectedDraftId) {
        return false;
      }
      await kv.delete(DRAFT_KEY);
      return true;
    });

    if (cleared) {
      await this.backend.deleteAlarm();
    }
    return cleared;
  }

  async handleAlarm(): Promise<boolean> {
    const now = this.now();
    const outcome = await this.backend.transaction(async (kv) => {
      const draft = await kv.get<DraftOrder>(DRAFT_KEY);
      if (!draft) {
        return { deleted: false, nextAlarmMs: null as number | null };
      }
      const expiresAtMs = Date.parse(draft.expiresAt);
      if (expiresAtMs <= now) {
        await kv.delete(DRAFT_KEY);
        return { deleted: true, nextAlarmMs: null as number | null };
      }
      return { deleted: false, nextAlarmMs: expiresAtMs };
    });

    if (outcome.nextAlarmMs !== null) {
      await this.backend.setAlarm(outcome.nextAlarmMs);
    }
    return outcome.deleted;
  }

  async upsertEventSubscription(input: {
    subscriptionId?: string;
    orgId: string;
    userId: string;
    eventNames: EventName[];
    mode: EventDeliveryMode;
    webhookUrl?: string;
    webhookSecret?: string;
  }): Promise<EventSubscriptionRecord> {
    const nowIso = new Date(this.now()).toISOString();
    return this.backend.transaction(async (kv) => {
      const map =
        (await kv.get<Record<string, EventSubscriptionRecord>>(
          EVENT_SUBSCRIPTIONS_KEY,
        )) ?? {};
      const subscriptionId = input.subscriptionId?.trim() || crypto.randomUUID();
      const existing = map[subscriptionId];
      const record: EventSubscriptionRecord = {
        subscriptionId,
        orgId: input.orgId,
        userId: input.userId,
        eventNames: [...new Set(input.eventNames)],
        mode: input.mode,
        ...(input.webhookUrl ? { webhookUrl: input.webhookUrl } : {}),
        ...(input.webhookSecret
          ? { webhookSecret: input.webhookSecret }
          : existing?.webhookSecret
            ? { webhookSecret: existing.webhookSecret }
            : {}),
        lastCursor: existing?.lastCursor ?? null,
        active: true,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      map[subscriptionId] = record;
      await kv.put(EVENT_SUBSCRIPTIONS_KEY, map);
      return record;
    });
  }

  async listEventSubscriptions(): Promise<EventSubscriptionRecord[]> {
    return this.backend.transaction(async (kv) => {
      const map =
        (await kv.get<Record<string, EventSubscriptionRecord>>(
          EVENT_SUBSCRIPTIONS_KEY,
        )) ?? {};
      return Object.values(map).filter((s) => s.active);
    });
  }

  async removeEventSubscription(subscriptionId?: string): Promise<number> {
    return this.backend.transaction(async (kv) => {
      const map =
        (await kv.get<Record<string, EventSubscriptionRecord>>(
          EVENT_SUBSCRIPTIONS_KEY,
        )) ?? {};
      let removed = 0;
      if (subscriptionId) {
        if (map[subscriptionId]?.active) {
          map[subscriptionId] = {
            ...map[subscriptionId],
            active: false,
            updatedAt: new Date(this.now()).toISOString(),
          };
          removed = 1;
        }
      } else {
        const nowIso = new Date(this.now()).toISOString();
        for (const [id, sub] of Object.entries(map)) {
          if (sub.active) {
            map[id] = { ...sub, active: false, updatedAt: nowIso };
            removed += 1;
          }
        }
      }
      await kv.put(EVENT_SUBSCRIPTIONS_KEY, map);
      return removed;
    });
  }

  async hasDeliveredEvent(
    eventId: string,
    subscriptionId: string,
  ): Promise<boolean> {
    const key = `${subscriptionId}:${eventId}`;
    return this.backend.transaction(async (kv) => {
      const delivered = (await kv.get<string[]>(EVENT_DELIVERED_IDS_KEY)) ?? [];
      return delivered.includes(key);
    });
  }

  async recordEventDelivery(input: {
    eventId: string;
    subscriptionId: string;
    name: EventName;
    cursor: string;
    timestamp: string;
    data: Record<string, unknown>;
    pushToInbox?: boolean;
    thresholdInfo?: { month: string; total: number; threshold: number };
  }): Promise<{ alreadyDelivered: boolean; thresholdAlreadySent: boolean }> {
    const dedupKey = `${input.subscriptionId}:${input.eventId}`;
    const nowIso = new Date(this.now()).toISOString();

    return this.backend.transaction(async (kv) => {
      const delivered = (await kv.get<string[]>(EVENT_DELIVERED_IDS_KEY)) ?? [];
      if (delivered.includes(dedupKey)) {
        return { alreadyDelivered: true, thresholdAlreadySent: false };
      }

      if (input.name === "sales.threshold_reached" && input.thresholdInfo) {
        const lastThreshold = await kv.get<LastThresholdRecord>(LAST_THRESHOLD_KEY);
        if (lastThreshold && lastThreshold.month === input.thresholdInfo.month) {
          delivered.push(dedupKey);
          await kv.put(
            EVENT_DELIVERED_IDS_KEY,
            delivered.slice(-MAX_DELIVERED_IDS),
          );
          return { alreadyDelivered: false, thresholdAlreadySent: true };
        }
        await kv.put(LAST_THRESHOLD_KEY, {
          month: input.thresholdInfo.month,
          total: input.thresholdInfo.total,
          threshold: input.thresholdInfo.threshold,
          eventId: input.eventId,
          notifiedAt: nowIso,
        } satisfies LastThresholdRecord);
      }

      delivered.push(dedupKey);
      await kv.put(EVENT_DELIVERED_IDS_KEY, delivered.slice(-MAX_DELIVERED_IDS));

      if (input.pushToInbox) {
        const inbox =
          (await kv.get<PushEventInboxItem[]>(EVENT_PUSH_INBOX_KEY)) ?? [];
        inbox.push({
          eventId: input.eventId,
          subscriptionId: input.subscriptionId,
          name: input.name,
          cursor: input.cursor,
          timestamp: input.timestamp,
          data: input.data,
          deliveredAt: nowIso,
        });
        await kv.put(EVENT_PUSH_INBOX_KEY, inbox.slice(-MAX_PUSH_INBOX));
      }

      const map =
        (await kv.get<Record<string, EventSubscriptionRecord>>(
          EVENT_SUBSCRIPTIONS_KEY,
        )) ?? {};
      if (map[input.subscriptionId]) {
        map[input.subscriptionId] = {
          ...map[input.subscriptionId],
          lastCursor: input.cursor,
          updatedAt: nowIso,
        };
        await kv.put(EVENT_SUBSCRIPTIONS_KEY, map);
      }

      return { alreadyDelivered: false, thresholdAlreadySent: false };
    });
  }

  async getPushEvents(limit = 50): Promise<{
    events: PushEventInboxItem[];
    lastThresholdNotified: LastThresholdRecord | null;
  }> {
    return this.backend.transaction(async (kv) => {
      const inbox =
        (await kv.get<PushEventInboxItem[]>(EVENT_PUSH_INBOX_KEY)) ?? [];
      const lastThreshold =
        (await kv.get<LastThresholdRecord>(LAST_THRESHOLD_KEY)) ?? null;
      return {
        events: inbox.slice(-Math.max(1, Math.min(100, limit))),
        lastThresholdNotified: lastThreshold,
      };
    });
  }

  async getLastThresholdNotified(): Promise<LastThresholdRecord | null> {
    return this.backend.transaction(async (kv) => {
      return (await kv.get<LastThresholdRecord>(LAST_THRESHOLD_KEY)) ?? null;
    });
  }
}

/**
 * SQLite-backed Durable Object storing strongly consistent per-user draft order state
 * and write rate-limit counters for one `(orgId, userId)` identity.
 */
export class UserState extends DurableObject<Env> {
  private readonly core: UserStateCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new UserStateCore({
      transaction: (fn) => this.ctx.storage.transaction((txn) => fn(txn)),
      setAlarm: (scheduledTimeMs) => this.ctx.storage.setAlarm(scheduledTimeMs),
      deleteAlarm: () => this.ctx.storage.deleteAlarm(),
    });
  }

  async checkAndRecordWrite(): Promise<RateLimitResult> {
    return this.core.checkAndRecordWrite();
  }

  async checkAndRecordSearch(): Promise<RateLimitResult> {
    return this.core.checkAndRecordSearch();
  }

  async getDraft(): Promise<DraftOrder | null> {
    return this.core.getDraft();
  }

  async addToDraft(input: {
    customerId?: string | null;
    customerName?: string | null;
    productId: string;
    productName?: string;
    unitPrice?: string;
    quantity: number;
    replaceQuantity?: boolean;
  }): Promise<DraftOrder> {
    return this.core.addToDraft(input);
  }

  async clearDraft(expectedDraftId?: string): Promise<boolean> {
    return this.core.clearDraft(expectedDraftId);
  }

  override async alarm(): Promise<void> {
    await this.core.handleAlarm();
  }

  async upsertEventSubscription(input: {
    subscriptionId?: string;
    orgId: string;
    userId: string;
    eventNames: EventName[];
    mode: EventDeliveryMode;
    webhookUrl?: string;
    webhookSecret?: string;
  }): Promise<EventSubscriptionRecord> {
    return this.core.upsertEventSubscription(input);
  }

  async listEventSubscriptions(): Promise<EventSubscriptionRecord[]> {
    return this.core.listEventSubscriptions();
  }

  async removeEventSubscription(subscriptionId?: string): Promise<number> {
    return this.core.removeEventSubscription(subscriptionId);
  }

  async hasDeliveredEvent(
    eventId: string,
    subscriptionId: string,
  ): Promise<boolean> {
    return this.core.hasDeliveredEvent(eventId, subscriptionId);
  }

  async recordEventDelivery(input: {
    eventId: string;
    subscriptionId: string;
    name: EventName;
    cursor: string;
    timestamp: string;
    data: Record<string, unknown>;
    pushToInbox?: boolean;
    thresholdInfo?: { month: string; total: number; threshold: number };
  }): Promise<{ alreadyDelivered: boolean; thresholdAlreadySent: boolean }> {
    return this.core.recordEventDelivery(input);
  }

  async getPushEvents(limit = 50): Promise<{
    events: PushEventInboxItem[];
    lastThresholdNotified: LastThresholdRecord | null;
  }> {
    return this.core.getPushEvents(limit);
  }

  async getLastThresholdNotified(): Promise<LastThresholdRecord | null> {
    return this.core.getLastThresholdNotified();
  }
}
