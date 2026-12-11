import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { emitToolTelemetry, safeActorRef, withSpan, type SpanRecord, type ToolTelemetryRecord } from "../../src/observability";

describe("Step 17 Observability, Spans, Eval Coverage & Architecture Artifacts", () => {
  it("withSpan emits structured timing spans without leaking secrets or emails", async () => {
    const recorded: Array<SpanRecord | ToolTelemetryRecord> = [];

    const result = await withSpan(
      {
        span: "db.tenant.tx",
        orgId: "org-alpha",
        actorId: "alice@example.com",
        attributes: {
          tier: "shared",
          secretToken: "should-be-stripped",
          databaseUrl: "postgres://user:pass@neon/db",
          note: "Connecting with Bearer eyJhbGciOi.payload.sig",
        },
        sink: (r) => recorded.push(r),
      },
      async () => 42,
    );

    expect(result).toBe(42);
    expect(recorded).toHaveLength(1);
    const spanRec = recorded[0] as SpanRecord;
    expect(spanRec.event).toBe("mcp_span");
    expect(spanRec.status).toBe("ok");
    expect(spanRec.actorId).toBe("[redacted-email]");
    expect(spanRec.attributes?.tier).toBe("shared");
    expect(spanRec.attributes?.secretToken).toBeUndefined();
    expect(spanRec.attributes?.databaseUrl).toBeUndefined();
    expect(spanRec.attributes?.note).toBe("Connecting with Bearer [REDACTED]");
  });

  it("withSpan captures errorType safely on exception and emitToolTelemetry logs per-tool outcomes", async () => {
    const recorded: Array<SpanRecord | ToolTelemetryRecord> = [];

    await expect(
      withSpan(
        {
          span: "queue.events.batch",
          orgId: "org-beta",
          actorId: "user-bob",
          sink: (r) => recorded.push(r),
        },
        async () => {
          throw new RangeError("Postgres postgres://u:p@host/db refused");
        },
      ),
    ).rejects.toThrow(/refused/);

    expect((recorded[0] as SpanRecord).status).toBe("error");
    expect((recorded[0] as SpanRecord).errorType).toBe("RangeError");

    const telemetry = emitToolTelemetry(
      {
        traceId: "tr-123",
        tool: "list_orders",
        orgId: "org-alpha",
        actorId: "user-alice",
        role: "owner",
        durationMs: 28,
        result: "ok",
      },
      (r) => recorded.push(r),
    );
    expect(telemetry.event).toBe("mcp_tool_call");
    expect(telemetry.tool).toBe("list_orders");
    expect(telemetry.durationMs).toBe(28);
    expect(safeActorRef("alice@test.com")).toBe("[redacted-email]");
  });

  it("evals/prompts.json contains 30 realistic prompts with expected tools and widgets", () => {
    const promptsPath = path.join(process.cwd(), "evals", "prompts.json");
    const prompts = JSON.parse(fs.readFileSync(promptsPath, "utf8")) as Array<{
      id: string;
      prompt: string;
      expectedTool: string;
      expectedWidget: string | null;
      readOnly: boolean;
    }>;

    expect(prompts).toHaveLength(30);
    expect(prompts.every((p) => p.id && p.prompt.length > 10 && p.expectedTool)).toBe(true);
    const widgetPrompts = prompts.filter((p) => p.expectedWidget !== null);
    expect(widgetPrompts.length).toBeGreaterThanOrEqual(4);
    expect(prompts.some((p) => p.readOnly === true)).toBe(true);
    expect(prompts.some((p) => p.readOnly === false)).toBe(true);
  });
});
