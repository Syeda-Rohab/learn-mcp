const fs = require("node:fs");
const path = require("node:path");
const { Client } = require("pg");

function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const vars = {};
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    vars[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
  return vars;
}

async function main() {
  const vars = {
    ...parseEnvFile(path.join(process.cwd(), ".dev.vars")),
    ...parseEnvFile(path.join(process.cwd(), ".env")),
    ...process.env,
  };
  const sharedEntry = (vars.TENANT_DATABASE_URLS || "")
    .split(",")
    .map((s) => s.trim())
    .find((s) => s.startsWith("shared="));
  if (!sharedEntry) {
    throw new Error("shared= URL not found in TENANT_DATABASE_URLS.");
  }
  const dbUrl = sharedEntry.slice("shared=".length);
  const orgId = vars.SEED_ALPHA_ORG_ID || "pi8q72R5Nsp8o12YwfezmWLQXrqo00dx";
  const dummyVector = `[${Array(1024).fill(0.03125).join(",")}]`;

  const client = new Client({ connectionString: dbUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.current_org_id', $1, true)", [orgId]);

    const resDefault = await client.query(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT document_id, line, content, 1 - (embedding <=> $1::vector) AS similarity
       FROM policy_passages
       WHERE org_id = $2
       ORDER BY embedding <=> $1::vector ASC
       LIMIT 3`,
      [dummyVector, orgId],
    );
    console.log("=== EXPLAIN (default planner on current table size) ===");
    for (const r of resDefault.rows) console.log(r["QUERY PLAN"]);

    await client.query("SET LOCAL enable_seqscan = off");
    const resForcedIdx = await client.query(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT document_id, line, content, 1 - (embedding <=> $1::vector) AS similarity
       FROM policy_passages
       WHERE org_id = $2
       ORDER BY embedding <=> $1::vector ASC
       LIMIT 3`,
      [dummyVector, orgId],
    );
    console.log("\n=== EXPLAIN (enable_seqscan = off verifying HNSW index) ===");
    for (const r of resForcedIdx.rows) console.log(r["QUERY PLAN"]);

    await client.query("COMMIT");
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error("Explain error:", err.message);
  process.exitCode = 1;
});
