const { Client } = require("pg");
const fs = require("fs");
const path = require("path");

const env = fs.readFileSync(".dev.vars", "utf8");
const match = env.match(/^DATABASE_URL\s*=\s*["']?(.+?)["']?\s*$/m);

if (!match) throw new Error("DATABASE_URL missing from .dev.vars");

const client = new Client({ connectionString: match[1] });

client.on("error", (err) => {
  console.error("Database connection error:", err.message);
});

async function main() {
  await client.connect();

  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const folder = path.join(__dirname, "migrations");
  const files = fs.readdirSync(folder)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  for (const file of files) {
    const done = await client.query(
      "SELECT 1 FROM public.schema_migrations WHERE filename = $1",
      [file]
    );

    if (done.rowCount) {
      console.log("Already applied:", file);
      continue;
    }

    const sql = fs.readFileSync(path.join(folder, file), "utf8");

    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query(
        "INSERT INTO public.schema_migrations (filename) VALUES ($1)",
        [file]
      );
      await client.query("COMMIT");
      console.log("Applied:", file);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
}

main()
  .catch((error) => {
    console.error("Migration failed:", error.message);
    process.exitCode = 1;
  })
  .finally(() => client.end());