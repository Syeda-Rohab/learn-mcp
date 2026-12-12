import { redactSecrets } from "./security";

export interface SpanRecord {
  timestamp: string;
  event: "mcp_span";
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  span: string;
  orgId: string;
  actorId: string;
  durationMs: number;
  status: "ok" | "error";
  errorType?: string;
  attributes?: Record<string, string | number | boolean>;
}

export interface ToolTelemetryRecord {
  timestamp: string;
  event: "mcp_tool_call";
  traceId: string;
  tool: string;
  orgId: string;
  actorId: string;
  role: string;
  durationMs: number;
  result: "ok" | "tool_error" | "error";
  errorType?: string;
}

export type TelemetrySink = (record: SpanRecord | ToolTelemetryRecord) => void;

const SECRET_ATTR_KEY = /secret|token|password|key|email|phone|authorization|credential|url/i;

function sanitizeAttributes(
  attrs?: Record<string, unknown>,
): Record<string, string | number | boolean> | undefined {
  if (!attrs) return undefined;
  const clean: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (SECRET_ATTR_KEY.test(k)) continue;
    if (typeof v === "string") {
      clean[k] = redactSecrets(v).slice(0, 120);
    } else if (typeof v === "number" && Number.isFinite(v)) {
      clean[k] = v;
    } else if (typeof v === "boolean") {
      clean[k] = v;
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

/**
 * Generates an opaque, non-reversible identifier prefix when logging actor context,
 * while retaining authenticated opaque Better Auth user IDs safely without emails/PII.
 */
export function safeActorRef(userId: string | undefined): string {
  const cleaned = String(userId ?? "").trim();
  if (!cleaned) return "anonymous";
  return cleaned.includes("@") ? "[redacted-email]" : cleaned.slice(0, 64);
}

/**
 * Records a custom span around database queries, Queue operations, Workflow runs, and MCP handlers.
 * Emits structured JSON picked up by Cloudflare Workers Logs & Traces without leaking secrets or PII.
 */
export async function withSpan<T>(
  options: {
    span: string;
    traceId?: string;
    parentSpanId?: string;
    orgId?: string;
    actorId?: string;
    attributes?: Record<string, unknown>;
    sink?: TelemetrySink;
  },
  fn: (spanCtx: { traceId: string; spanId: string }) => Promise<T>,
): Promise<T> {
  const started = Date.now();
  const traceId = options.traceId ?? crypto.randomUUID();
  const spanId = crypto.randomUUID().slice(0, 16);
  const sink = options.sink ?? ((rec) => console.info(JSON.stringify(rec)));

  try {
    const value = await fn({ traceId, spanId });
    sink({
      timestamp: new Date().toISOString(),
      event: "mcp_span",
      traceId,
      spanId,
      ...(options.parentSpanId ? { parentSpanId: options.parentSpanId } : {}),
      span: options.span,
      orgId: options.orgId ?? "unassigned",
      actorId: safeActorRef(options.actorId),
      durationMs: Math.max(0, Date.now() - started),
      status: "ok",
      ...(sanitizeAttributes(options.attributes)
        ? { attributes: sanitizeAttributes(options.attributes) }
        : {}),
    });
    return value;
  } catch (err) {
    sink({
      timestamp: new Date().toISOString(),
      event: "mcp_span",
      traceId,
      spanId,
      ...(options.parentSpanId ? { parentSpanId: options.parentSpanId } : {}),
      span: options.span,
      orgId: options.orgId ?? "unassigned",
      actorId: safeActorRef(options.actorId),
      durationMs: Math.max(0, Date.now() - started),
      status: "error",
      errorType: err instanceof Error ? err.name : "UnknownError",
      ...(sanitizeAttributes(options.attributes)
        ? { attributes: sanitizeAttributes(options.attributes) }
        : {}),
    });
    throw err;
  }
}

export function emitToolTelemetry(
  input: {
    traceId: string;
    tool: string;
    orgId: string;
    actorId: string;
    role: string;
    durationMs: number;
    result: "ok" | "tool_error" | "error";
    errorType?: string;
  },
  sink?: TelemetrySink,
): ToolTelemetryRecord {
  const rec: ToolTelemetryRecord = {
    timestamp: new Date().toISOString(),
    event: "mcp_tool_call",
    traceId: input.traceId,
    tool: input.tool,
    orgId: input.orgId,
    actorId: safeActorRef(input.actorId),
    role: input.role,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    result: input.result,
    ...(input.errorType ? { errorType: redactSecrets(input.errorType).slice(0, 60) } : {}),
  };

  if (sink) {
    sink(rec);
  } else {
    console.info(JSON.stringify(rec));
  }
  return rec;
}
