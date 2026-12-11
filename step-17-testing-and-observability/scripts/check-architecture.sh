#!/usr/bin/env bash
# ==============================================================================
# Architecture Boundary Check (step-17-testing-and-observability)
# ==============================================================================
# Enforces the structural rules declared in ARCHITECTURE.md.
#
# LIMITATIONS (what static grep/regex checks CANNOT catch):
#   1. Dynamic imports such as `await import("p" + "g")` or indirect re-exports.
#   2. Dynamically concatenated SQL strings constructing `set_config(...)` at runtime.
#   3. Business-logic bugs, missing runtime RLS assertions inside a query, or semantic errors.
#   4. Behavior that only manifests in live Workers runtime, Neon Postgres, or external clients.
# ==============================================================================
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

FAILURES=0

fail() {
  local rule="$1"
  local file="$2"
  local line="$3"
  local detail="$4"
  echo "ARCHITECTURE VIOLATION [$rule] at $file:$line -> $detail" >&2
  FAILURES=$((FAILURES + 1))
}

# Verify required directories & documentation exist (fail closed if anything is missing)
for req in "ARCHITECTURE.md" "OBSERVABILITY.md" "src" "widgets" "scripts" "test"; do
  if [ ! -e "$req" ]; then
    echo "ARCHITECTURE CHECK ERROR: required path '$req' is missing in $ROOT_DIR" >&2
    exit 1
  fi
done

echo "Checking architecture boundaries in $ROOT_DIR ..."

# Rule 1a: Only src/tenantRouter.ts (and offline CLI scripts/) may import "pg"
while IFS=: read -r file line content; do
  [ -z "$file" ] && continue
  case "$file" in
    src/tenantRouter.ts|./src/tenantRouter.ts) ;;
    *)
      fail "Rule-1-Single-DB-Driver" "$file" "$line" "Forbidden import of 'pg' outside src/tenantRouter.ts: ${content:0:120}"
      ;;
  esac
done < <(grep -rnE --exclude-dir=generated "from ['\"]pg['\"]|require\(['\"]pg['\"]\)" src widgets || true)

# Rule 1b: Only src/tenantRouter.ts may call set_config('app.current_org_id', ...)
while IFS=: read -r file line content; do
  [ -z "$file" ] && continue
  case "$file" in
    src/tenantRouter.ts|./src/tenantRouter.ts) ;;
    *)
      fail "Rule-1-Single-Tenant-GUC" "$file" "$line" "Forbidden set_config('app.current_org_id') outside src/tenantRouter.ts: ${content:0:120}"
      ;;
  esac
done < <(grep -rn --exclude-dir=generated "set_config('app.current_org_id'" src widgets || true)

# Rule 2: Widgets must not hand-build KV tenant keys or DO names
while IFS=: read -r file line content; do
  [ -z "$file" ] && continue
  fail "Rule-2-Tenant-Key-Boundary" "$file" "$line" "Widget must not access org KV/DO naming: ${content:0:120}"
done < <(grep -rnE "idFromName|tenantKey\(|tenantObjectName\(" widgets || true)

# Rule 3: Only entry/auth/security/router files read secret env properties directly
while IFS=: read -r file line content; do
  [ -z "$file" ] && continue
  case "$file" in
    src/index.ts|src/auth.ts|src/security.ts|src/tenantRouter.ts|src/worker-configuration.d.ts|worker-configuration.d.ts) ;;
    *)
      fail "Rule-3-Secrets-Boundary" "$file" "$line" "Secret env access outside allowed boundary modules: ${content:0:120}"
      ;;
  esac
done < <(grep -rnE --exclude-dir=generated "BETTER_AUTH_SECRET|REQUEST_STATE_HMAC_SECRET|SHARED_DATABASE_URL|ENTERPRISE_DATABASE_URL" src widgets || true)

# Rule 4: Tool inputSchema blocks must never accept caller-supplied orgId / org_id / userId / user_id
while IFS=: read -r file line content; do
  [ -z "$file" ] && continue
  fail "Rule-4-No-Identity-InputSchema" "$file" "$line" "Caller-asserted identity field in MCP tool inputSchema: ${content:0:120}"
done < <(node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  for (const f of fs.readdirSync("src").filter((n) => n.endsWith(".ts"))) {
    const p = path.join("src", f);
    const lines = fs.readFileSync(p, "utf8").split(/\r?\n/);
    let inInputSchema = false;
    let depth = 0;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/inputSchema\s*:/.test(l)) {
        inInputSchema = true;
        depth = (l.match(/\{/g) || []).length - (l.match(/\}/g) || []).length;
        continue;
      }
      if (inInputSchema) {
        if (/^\s*(orgId|org_id|userId|user_id)\s*:/.test(l)) {
          console.log(`src/${f}:${i + 1}:${l.trim()}`);
        }
        depth += (l.match(/\{/g) || []).length - (l.match(/\}/g) || []).length;
        if (depth <= 0 || /annotations\s*:/.test(l)) inInputSchema = false;
      }
    }
  }
' || { echo "ARCHITECTURE CHECK ERROR: Rule 4 scanner failed" >&2; exit 1; })

# Rule 5: No client-locked APIs (window.openai) or dangerouslySetInnerHTML in handwritten src/ or widgets/
while IFS=: read -r file line content; do
  [ -z "$file" ] && continue
  fail "Rule-5-Portable-Safe-UI" "$file" "$line" "Forbidden window.openai or dangerouslySetInnerHTML usage: ${content:0:120}"
done < <(grep -rnE --exclude-dir=generated "window\.openai|dangerouslySetInnerHTML" src widgets || true)

# Rule 6: Widgets cannot import server source files directly
while IFS=: read -r file line content; do
  [ -z "$file" ] && continue
  fail "Rule-6-Widget-Isolation" "$file" "$line" "Widget must never import server code from src/: ${content:0:120}"
done < <(grep -rnE "from ['\"].*/src/" widgets || true)

if [ "$FAILURES" -gt 0 ]; then
  echo "FAILED: $FAILURES architecture boundary violation(s) detected." >&2
  exit 1
fi

echo "PASS: All 6 architecture boundary checks passed with 0 violations."
