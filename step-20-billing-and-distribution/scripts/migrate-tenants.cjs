const { Client } = require("pg");
const fs = require("node:fs");
const path = require("node:path");

function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const vars = {};
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    vars[key] = val;
  }
  return vars;
}

function getTenantTargets() {
  const fileVars = parseEnvFile(path.join(process.cwd(), ".dev.vars"));
  const listRaw = process.env.TENANT_DATABASE_URLS || fileVars.TENANT_DATABASE_URLS;
  if (listRaw) {
    return listRaw
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const eq = entry.indexOf("=");
        if (eq === -1) {
          throw new Error("Each TENANT_DATABASE_URLS entry must use label=connectionString format.");
        }
        return { label: entry.slice(0, eq).trim(), url: entry.slice(eq + 1).trim() };
      });
  }

  const singleUrl = process.env.DATABASE_URL || fileVars.DATABASE_URL;
  if (singleUrl) {
    return [{ label: "shared", url: singleUrl }];
  }

  throw new Error(
    "No database URLs configured. Set TENANT_DATABASE_URLS (e.g. shared=...,enterprise=...) or DATABASE_URL in .dev.vars or environment.",
  );
}

async function baselineIfPreExistingStep06(client, label) {
  const migCount = await client.query("SELECT COUNT(*)::int AS cnt FROM public.schema_migrations");
  if (migCount.rows[0].cnt > 0) return;

  const existing = await client.query(`
    SELECT
      to_regclass('staging.flat_sales') IS NOT NULL AS has_flat,
      to_regclass('public.orders') IS NOT NULL AS has_orders,
      COALESCE((
        SELECT c.relrowsecurity AND c.relforcerowsecurity
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'orders'
      ), false) AS has_rls
  `);
  const row = existing.rows[0];
  if (row.has_flat && row.has_orders) {
    await client.query(
      `INSERT INTO public.schema_migrations (filename) VALUES ($1), ($2) ON CONFLICT DO NOTHING`,
      ["001_create_flat_sales.sql", "002_normalize_sales.sql"],
    );
    console.log(`[${label}] baselined pre-existing Step 05/06 tables (001, 002)`);
    if (row.has_rls) {
      await client.query(
        `INSERT INTO public.schema_migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING`,
        ["003_rls_and_role.sql"],
      );
      console.log(`[${label}] baselined pre-existing Step 06 RLS & role (003)`);
    }
  }
}

async function migrateTarget(target, migrationFiles, migrationsDir) {
  const client = new Client({ connectionString: target.url });
  try {
    await client.connect();
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await baselineIfPreExistingStep06(client, target.label);

    for (const file of migrationFiles) {
      const existing = await client.query(
        "SELECT 1 FROM public.schema_migrations WHERE filename = $1",
        [file],
      );
      if (existing.rowCount > 0) {
        console.log(`[${target.label}] already applied: ${file}`);
        continue;
      }

      const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO public.schema_migrations (filename) VALUES ($1)",
          [file],
        );
        await client.query("COMMIT");
        console.log(`[${target.label}] applied: ${file}`);
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(`[${target.label}] failed on ${file}: ${err.message}`);
      }
    }
  } finally {
    await client.end().catch(() => {});
  }
}

async function main() {
  const targets = getTenantTargets();
  const migrationsDir = path.join(process.cwd(), "db", "migrations");
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  console.log(`Running ${migrationFiles.length} migration(s) across ${targets.length} tenant database(s)...`);
  for (const target of targets) {
    await migrateTarget(target, migrationFiles, migrationsDir);
  }
  console.log("All tenant databases migrated.");
}

main().catch((err) => {
  console.error("Tenant migration error:", err.message);
  process.exitCode = 1;
});
