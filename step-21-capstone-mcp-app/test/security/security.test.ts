import { describe, expect, it } from "vitest";
import {
  redactSecrets,
  sanitizeUntrustedText,
  TOOL_SCOPE_MAP,
  verifyTokenClaimsForServer,
} from "../../src/security";

describe("Step 21 Security Controls", () => {
  it("validates token issuer, audience, and expiry while rejecting foreign tokens", () => {
    const now = Math.floor(Date.now() / 1000);
    const ok = verifyTokenClaimsForServer(
      {
        iss: "https://learn-mcp-step-21.syedarohaba.workers.dev/api/auth",
        aud: "https://learn-mcp-step-21.syedarohaba.workers.dev/mcp",
        sub: "user-1",
        exp: now + 300,
      },
      {
        expectedIssuer: "https://learn-mcp-step-21.syedarohaba.workers.dev/api/auth",
        expectedAudience: "https://learn-mcp-step-21.syedarohaba.workers.dev/mcp",
        nowSeconds: now,
      },
    );
    expect(ok.ok).toBe(true);

    const wrongAud = verifyTokenClaimsForServer(
      {
        iss: "https://learn-mcp-step-21.syedarohaba.workers.dev/api/auth",
        aud: "https://learn-mcp-step-20.syedarohaba.workers.dev/mcp",
        sub: "user-1",
        exp: now + 300,
      },
      {
        expectedIssuer: "https://learn-mcp-step-21.syedarohaba.workers.dev/api/auth",
        expectedAudience: "https://learn-mcp-step-21.syedarohaba.workers.dev/mcp",
        nowSeconds: now,
      },
    );
    expect(wrongAud.ok).toBe(false);
  });

  it("scrubs secrets and control characters from untrusted notes", () => {
    expect(redactSecrets("Bearer abc.def.ghi postgresql://user:pass@host/db")).not.toContain("pass");
    expect(sanitizeUntrustedText("hello\nworld\u0007")).toBe("hello world");
    expect(TOOL_SCOPE_MAP.approve_purchase_order).toEqual(["mcp:admin"]);
  });
});
