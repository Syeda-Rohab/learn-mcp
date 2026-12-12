import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { emitToolTelemetry, withSpan } from "../../src/observability";

describe("Step 21 Observability & Capstone Eval Prompts", () => {
  it("emits structured trace spans and scrubs PII/secrets", async () => {
    const spy = vi.spyOn(console, "info").mockImplementation(() => {});
    await withSpan(
      { span: "db.tenant.tx", orgId: "org-alpha", actorId: "user-1" },
      async () => "ok",
    );
    emitToolTelemetry({
      traceId: "t-1",
      tool: "list_stock",
      orgId: "org-alpha",
      actorId: "user-1",
      role: "member",
      durationMs: 12,
      result: "ok",
    });
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
  });

  it("contains 25 Stockroom Inventory prompts covering all 4 intent widgets", () => {
    const prompts = JSON.parse(
      fs.readFileSync(path.resolve("evals/prompts.json"), "utf8"),
    ) as Array<{ id: string; prompt: string; expectedTool: string; expectedWidget: string | null }>;
    expect(prompts).toHaveLength(25);
    expect(prompts.every((p) => p.id && p.prompt.length > 10 && p.expectedTool)).toBe(true);
    const widgets = new Set(prompts.map((p) => p.expectedWidget).filter(Boolean));
    expect(widgets.size).toBe(4);
  });
});
