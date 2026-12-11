import { DurableObject } from "cloudflare:workers";

export type PlanStatusValue = "active" | "past_due" | "canceled";

export interface CompanyMeterRecord {
  periodKey: string;
  used: number;
  limit: number;
  planId: string;
  status: PlanStatusValue;
  updatedAt: string;
}

export interface ConsumeQuotaInput {
  periodKey: string;
  planId: string;
  limit: number;
  status: PlanStatusValue;
}

export interface ConsumeQuotaResult {
  allowed: boolean;
  reason?: "limit_exceeded" | "plan_canceled";
  periodKey: string;
  planId: string;
  status: PlanStatusValue;
  used: number;
  limit: number;
  remaining: number;
}

export interface CompanyMeterStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  transaction<T>(closure: () => Promise<T>): Promise<T>;
}

export class InMemoryCompanyMeterStorage implements CompanyMeterStorage {
  private readonly store = new Map<string, unknown>();
  private queue: Promise<void> = Promise.resolve();

  async get<T>(key: string): Promise<T | undefined> {
    return this.store.get(key) as T | undefined;
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.store.set(key, value);
  }

  async transaction<T>(closure: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.queue;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await closure();
    } finally {
      release();
    }
  }
}

const METER_STORAGE_KEY = "company_meter_v1";

/**
 * Atomic per-company usage meter core.
 * Ensures concurrent tool calls cannot exceed the active monthly call limit
 * and preserves single-tenant isolation when backed by DO key `org:<orgId>`.
 */
export class CompanyMeterCore {
  constructor(private readonly storage: CompanyMeterStorage) {}

  private normalizeRecord(
    existing: CompanyMeterRecord | undefined,
    defaults: {
      periodKey: string;
      planId?: string;
      limit?: number;
      status?: PlanStatusValue;
    },
  ): CompanyMeterRecord {
    const periodKey = defaults.periodKey;
    const limit = typeof defaults.limit === "number" ? Math.max(0, Math.floor(defaults.limit)) : (existing?.limit ?? 5);
    const planId = defaults.planId ?? existing?.planId ?? "free";
    const status = defaults.status ?? existing?.status ?? "active";
    const samePeriod = existing && existing.periodKey === periodKey;

    return {
      periodKey,
      used: samePeriod ? existing.used : 0,
      limit,
      planId,
      status,
      updatedAt: existing?.updatedAt ?? new Date().toISOString(),
    };
  }

  async getUsage(input: {
    periodKey: string;
    planId?: string;
    limit?: number;
    status?: PlanStatusValue;
  }): Promise<CompanyMeterRecord> {
    return this.storage.transaction(async () => {
      const existing = await this.storage.get<CompanyMeterRecord>(METER_STORAGE_KEY);
      const record = this.normalizeRecord(existing, input);
      if (!existing || existing.periodKey !== record.periodKey) {
        record.updatedAt = new Date().toISOString();
        await this.storage.put(METER_STORAGE_KEY, record);
      }
      return { ...record };
    });
  }

  async syncPlan(input: {
    periodKey: string;
    planId: string;
    limit: number;
    status: PlanStatusValue;
  }): Promise<CompanyMeterRecord> {
    return this.storage.transaction(async () => {
      const existing = await this.storage.get<CompanyMeterRecord>(METER_STORAGE_KEY);
      const record = this.normalizeRecord(existing, input);
      record.planId = input.planId;
      record.limit = Math.max(0, Math.floor(input.limit));
      record.status = input.status;
      record.updatedAt = new Date().toISOString();
      await this.storage.put(METER_STORAGE_KEY, record);
      return { ...record };
    });
  }

  async consumeCall(input: ConsumeQuotaInput): Promise<ConsumeQuotaResult> {
    return this.storage.transaction(async () => {
      const existing = await this.storage.get<CompanyMeterRecord>(METER_STORAGE_KEY);
      const record = this.normalizeRecord(existing, input);

      if (record.status === "canceled") {
        await this.storage.put(METER_STORAGE_KEY, {
          ...record,
          updatedAt: new Date().toISOString(),
        });
        return {
          allowed: false,
          reason: "plan_canceled",
          periodKey: record.periodKey,
          planId: record.planId,
          status: record.status,
          used: record.used,
          limit: record.limit,
          remaining: 0,
        };
      }

      if (record.used >= record.limit) {
        await this.storage.put(METER_STORAGE_KEY, {
          ...record,
          updatedAt: new Date().toISOString(),
        });
        return {
          allowed: false,
          reason: "limit_exceeded",
          periodKey: record.periodKey,
          planId: record.planId,
          status: record.status,
          used: record.used,
          limit: record.limit,
          remaining: 0,
        };
      }

      record.used += 1;
      record.updatedAt = new Date().toISOString();
      await this.storage.put(METER_STORAGE_KEY, record);

      return {
        allowed: true,
        periodKey: record.periodKey,
        planId: record.planId,
        status: record.status,
        used: record.used,
        limit: record.limit,
        remaining: Math.max(0, record.limit - record.used),
      };
    });
  }
}

export class CompanyMeter extends DurableObject<Env> {
  private readonly core: CompanyMeterCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new CompanyMeterCore({
      get: <T>(key: string) => this.ctx.storage.get<T>(key),
      put: <T>(key: string, value: T) => this.ctx.storage.put<T>(key, value),
      transaction: <T>(closure: () => Promise<T>) =>
        this.ctx.storage.transaction(async () => closure()),
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/usage" && request.method === "POST") {
      const body = (await request.json()) as {
        periodKey: string;
        planId?: string;
        limit?: number;
        status?: PlanStatusValue;
      };
      const record = await this.core.getUsage(body);
      return Response.json(record);
    }

    if (url.pathname === "/sync" && request.method === "POST") {
      const body = (await request.json()) as {
        periodKey: string;
        planId: string;
        limit: number;
        status: PlanStatusValue;
      };
      const record = await this.core.syncPlan(body);
      return Response.json(record);
    }

    if (url.pathname === "/consume" && request.method === "POST") {
      const body = (await request.json()) as ConsumeQuotaInput;
      const result = await this.core.consumeCall(body);
      return Response.json(result);
    }

    return new Response("Not Found", { status: 404 });
  }
}
