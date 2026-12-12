import { DurableObject } from "cloudflare:workers";

export const MAX_WRITES_PER_MINUTE = 20;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

const RATE_LIMIT_KEY = "rateLimitTimestamps";
const PO_DRAFT_KEY = "draftPurchaseOrder";

export interface DraftPoItem {
  productId: string;
  sku?: string;
  productName?: string;
  unitCost?: string;
  quantity: number;
}

export interface DraftPurchaseOrder {
  draftId: string;
  supplierId: string | null;
  supplierName?: string | null;
  items: DraftPoItem[];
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
 * (`UserState`) and Node-based concurrency/alarm tests:
 *  - Per-user 20/min write rate limit
 *  - Strongly consistent multi-message Purchase Order draft with 24h expiry alarm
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
        const oldest = recent[0] ?? now;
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

  async getDraft(): Promise<DraftPurchaseOrder | null> {
    const now = this.now();
    return this.backend.transaction(async (kv) => {
      const draft = await kv.get<DraftPurchaseOrder>(PO_DRAFT_KEY);
      if (!draft) return null;
      if (Date.parse(draft.expiresAt) <= now) {
        await kv.delete(PO_DRAFT_KEY);
        await this.backend.deleteAlarm();
        return null;
      }
      return draft;
    });
  }

  async addToDraft(input: {
    supplierId?: string | null;
    supplierName?: string | null;
    productId: string;
    sku?: string;
    productName?: string;
    unitCost?: string;
    quantity: number;
    replaceQuantity?: boolean;
  }): Promise<DraftPurchaseOrder> {
    const now = this.now();
    const expiresAtMs = now + DRAFT_TTL_MS;

    const draft = await this.backend.transaction(async (kv) => {
      const existing = await kv.get<DraftPurchaseOrder>(PO_DRAFT_KEY);
      const active = existing && Date.parse(existing.expiresAt) > now ? existing : null;

      if (
        active &&
        input.supplierId &&
        active.supplierId &&
        active.supplierId !== input.supplierId
      ) {
        throw new Error(
          `Your active PO draft is for supplier "${active.supplierName ?? active.supplierId}". Clear the draft or keep the same supplier.`,
        );
      }

      const items = active ? [...active.items] : [];
      const idx = items.findIndex((item) => item.productId === input.productId);
      if (idx >= 0) {
        items[idx] = {
          ...items[idx],
          sku: input.sku ?? items[idx].sku,
          productName: input.productName ?? items[idx].productName,
          unitCost: input.unitCost ?? items[idx].unitCost,
          quantity: input.replaceQuantity ? input.quantity : items[idx].quantity + input.quantity,
        };
      } else {
        items.push({
          productId: input.productId,
          sku: input.sku,
          productName: input.productName,
          unitCost: input.unitCost,
          quantity: input.quantity,
        });
      }

      const next: DraftPurchaseOrder = {
        draftId: active?.draftId ?? crypto.randomUUID(),
        supplierId: input.supplierId ?? active?.supplierId ?? null,
        supplierName: input.supplierName ?? active?.supplierName ?? null,
        items,
        updatedAt: new Date(now).toISOString(),
        expiresAt: new Date(expiresAtMs).toISOString(),
      };

      await kv.put(PO_DRAFT_KEY, next);
      return next;
    });

    await this.backend.setAlarm(expiresAtMs);
    return draft;
  }

  async clearDraft(expectedDraftId?: string): Promise<boolean> {
    const now = this.now();
    const cleared = await this.backend.transaction(async (kv) => {
      const existing = await kv.get<DraftPurchaseOrder>(PO_DRAFT_KEY);
      if (!existing || Date.parse(existing.expiresAt) <= now) {
        await kv.delete(PO_DRAFT_KEY);
        return false;
      }
      if (expectedDraftId && existing.draftId !== expectedDraftId) {
        return false;
      }
      await kv.delete(PO_DRAFT_KEY);
      return true;
    });

    if (cleared) {
      await this.backend.deleteAlarm();
    }
    return cleared;
  }

  async handleAlarm(): Promise<void> {
    const now = this.now();
    await this.backend.transaction(async (kv) => {
      const draft = await kv.get<DraftPurchaseOrder>(PO_DRAFT_KEY);
      if (draft && Date.parse(draft.expiresAt) <= now) {
        await kv.delete(PO_DRAFT_KEY);
      }
    });
  }
}

export class UserState extends DurableObject<Env> {
  private readonly core: UserStateCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new UserStateCore({
      transaction: <T>(fn: (kv: UserStateTxnKv) => Promise<T>) =>
        this.ctx.storage.transaction(async () =>
          fn({
            get: <V>(k: string) => this.ctx.storage.get<V>(k),
            put: <V>(k: string, v: V) => this.ctx.storage.put<V>(k, v),
            delete: (k: string) => this.ctx.storage.delete(k),
          }),
        ),
      setAlarm: (ms: number) => this.ctx.storage.setAlarm(ms),
      deleteAlarm: () => this.ctx.storage.deleteAlarm(),
    });
  }

  async checkAndRecordWrite(): Promise<RateLimitResult> {
    return this.core.checkAndRecordWrite();
  }

  async getDraft(): Promise<DraftPurchaseOrder | null> {
    return this.core.getDraft();
  }

  async addToDraft(input: {
    supplierId?: string | null;
    supplierName?: string | null;
    productId: string;
    sku?: string;
    productName?: string;
    unitCost?: string;
    quantity: number;
    replaceQuantity?: boolean;
  }): Promise<DraftPurchaseOrder> {
    return this.core.addToDraft(input);
  }

  async clearDraft(expectedDraftId?: string): Promise<boolean> {
    return this.core.clearDraft(expectedDraftId);
  }

  override async alarm(): Promise<void> {
    await this.core.handleAlarm();
  }
}
