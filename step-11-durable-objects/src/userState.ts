import { DurableObject } from "cloudflare:workers";

export const MAX_WRITES_PER_MINUTE = 20;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

const RATE_LIMIT_KEY = "rateLimitTimestamps";
const DRAFT_KEY = "draftOrder";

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
}
