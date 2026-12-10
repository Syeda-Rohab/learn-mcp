const fs = require("node:fs");
const path = require("node:path");
const { Client } = require("pg");

const EMBEDDING_MODEL = "@cf/baai/bge-m3";
const EMBEDDING_DIMENSIONS = 1024;

const DEFAULT_ALPHA_ORG_ID = "pi8q72R5Nsp8o12YwfezmWLQXrqo00dx";
const DEFAULT_BETA_ORG_ID = "2Y3PYvgHwD1mE6njXLnnRktP74cc2MOt";

const COMPANY_PRODUCTS = {
  "alpha-shared": [
    {
      sku: "SKU-4471-B",
      product_name: "Insulated Vaccine Cooler Box SKU-4471-B",
      current_price: "14500.00",
      description:
        "Portable cold-chain insulated vaccine carrier box keeping biopharma vials refrigerated at 2C to 8C during transit.",
    },
    {
      sku: "SKU-2104-A",
      product_name: "Wireless Thermal Barcode Printer SKU-2104-A",
      current_price: "8900.00",
      description:
        "Rechargeable handheld warehouse shipping label and barcode receipt printer for fast stockroom dispatch.",
    },
  ],
  "beta-enterprise": [
    {
      sku: "SKU-8830-C",
      product_name: "Digital Cold-Chain Temperature Logger SKU-8830-C",
      current_price: "420.00",
      description:
        "Continuous cryogenic and refrigerated warehouse probe logger tracking multi-year hospital cold-storage compliance.",
    },
  ],
};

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

function loadEnv() {
  const cwd = process.cwd();
  const fileVars = {
    ...parseEnvFile(path.join(cwd, ".dev.vars")),
    ...parseEnvFile(path.join(cwd, ".env")),
  };
  return { ...fileVars, ...process.env };
}

function assertValidVector(vector, idx) {
  if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Expected ${EMBEDDING_DIMENSIONS}-dim vector at index ${idx}, got ${Array.isArray(vector) ? vector.length : typeof vector}.`,
    );
  }
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    if (!Number.isFinite(Number(vector[i]))) {
      throw new Error(`Non-finite embedding value at index ${idx}[${i}].`);
    }
  }
  return vector.map(Number);
}

function parsePolicyPassages(content) {
  const passages = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || /^#{1,6}\s+/.test(trimmed)) continue;
    passages.push({ line: i + 1, content: trimmed });
  }
  return passages;
}

async function embedWithCloudflare(texts, envVars) {
  if (envVars.USE_TEST_EMBEDDER === "1") {
    const { testEmbedTexts } = await import("../src/shared-test-embedder.mjs");
    return texts.map((text, idx) => assertValidVector(testEmbedTexts([text])[0], idx));
  }

  // Prefer WORKERS_AI_API_TOKEN (explicitly distinct from CLOUDFLARE_API_TOKEN as required by Step 08).
  if (envVars.WORKERS_AI_API_TOKEN && envVars.CLOUDFLARE_ACCOUNT_ID) {
    const url = `https://api.cloudflare.com/client/v4/accounts/${envVars.CLOUDFLARE_ACCOUNT_ID}/ai/run/${EMBEDDING_MODEL}`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${envVars.WORKERS_AI_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: texts }),
    });
    const json = await res.json();
    if (!res.ok || !json.success || !Array.isArray(json.result?.data)) {
      throw new Error(`Workers AI REST API error (${res.status}): ${JSON.stringify(json.errors ?? json)}`);
    }
    if (json.result.data.length !== texts.length) {
      throw new Error(`Expected ${texts.length} embeddings, got ${json.result.data.length}.`);
    }
    return json.result.data.map(assertValidVector);
  }

  // Fallback: call our deployed Worker's `AI` binding endpoint protected by BETTER_AUTH_SECRET.
  if (envVars.EMBED_WORKER_URL && envVars.BETTER_AUTH_SECRET) {
    const res = await fetch(envVars.EMBED_WORKER_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-migration-secret": envVars.BETTER_AUTH_SECRET,
      },
      body: JSON.stringify({ text: texts }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Worker /embed error (${res.status}): ${text}`);
    }
    const json = JSON.parse(text);
    if (!Array.isArray(json.data) || json.data.length !== texts.length) {
      throw new Error(`Worker /embed returned unexpected vector count.`);
    }
    return json.data.map(assertValidVector);
  }

  throw new Error(
    "Missing Workers AI credentials. Set WORKERS_AI_API_TOKEN + CLOUDFLARE_ACCOUNT_ID (or EMBED_WORKER_URL + BETTER_AUTH_SECRET, or USE_TEST_EMBEDDER=1).",
  );
}

function getTenantTargets(envVars) {
  const raw = envVars.TENANT_DATABASE_URLS;
  if (!raw) {
    throw new Error("TENANT_DATABASE_URLS is required (format: shared=...,enterprise=...).");
  }
  const targets = {};
  for (const entry of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = entry.indexOf("=");
    if (eq === -1) throw new Error("Each TENANT_DATABASE_URLS entry must be label=url.");
    targets[entry.slice(0, eq).trim()] = entry.slice(eq + 1).trim();
  }
  return targets;
}

async function seedCompany(dbUrl, companyKey, folderName, orgId, envVars) {
  const policyDir = path.join(process.cwd(), "policies", folderName);
  const files = fs.readdirSync(policyDir).filter((f) => f.endsWith(".md")).sort();

  const docs = files.map((file) => {
    const raw = fs.readFileSync(path.join(policyDir, file), "utf8");
    const firstHeading = raw.split(/\r?\n/).find((l) => l.trim().startsWith("#")) ?? file;
    const title = firstHeading.replace(/^#+\s*/, "").trim();
    const passages = parsePolicyPassages(raw);
    return { documentId: file, title, passages };
  });

  const allPassageTexts = docs.flatMap((d) => d.passages.map((p) => p.content));
  const passageVectors = await embedWithCloudflare(allPassageTexts, envVars);

  const client = new Client({ connectionString: dbUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.current_org_id', $1, true)", [orgId]);

    // Ensure tenants metadata exists for enterprise routing.
    const tier = companyKey === "beta-enterprise" ? "enterprise" : "shared";
    const dbBinding = tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE";
    await client.query(
      `INSERT INTO public.tenants (org_id, tier, db_binding)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, db_binding = EXCLUDED.db_binding`,
      [orgId, tier, dbBinding],
    );

    // Ensure sample products have clear sentences + embeddings.
    const existingCats = await client.query(
      `SELECT category_id FROM public.categories WHERE org_id = $1 ORDER BY category_id LIMIT 1`,
      [orgId],
    );
    let categoryId = existingCats.rows[0]?.category_id;
    if (!categoryId) {
      const insertedCat = await client.query(
        `INSERT INTO public.categories (org_id, category_name)
         VALUES ($1, $2)
         RETURNING category_id`,
        [orgId, "Cold-Chain & Warehouse Equipment"],
      );
      categoryId = insertedCat.rows[0].category_id;
    }

    const extraProducts = COMPANY_PRODUCTS[companyKey] ?? [];
    for (const prod of extraProducts) {
      const existingProd = await client.query(
        `SELECT product_id FROM public.products WHERE org_id = $1 AND (sku = $2 OR product_name = $3) LIMIT 1`,
        [orgId, prod.sku, prod.product_name],
      );
      if (existingProd.rowCount > 0) {
        await client.query(
          `UPDATE public.products
           SET product_name = $3, sku = $4, description = $5, current_price = $6
           WHERE org_id = $1 AND product_id = $2`,
          [orgId, existingProd.rows[0].product_id, prod.product_name, prod.sku, prod.description, prod.current_price],
        );
      } else {
        await client.query(
          `INSERT INTO public.products (org_id, product_name, category_id, current_price, sku, description)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [orgId, prod.product_name, categoryId, prod.current_price, prod.sku, prod.description],
        );
      }
    }

    const allProductsRes = await client.query(
      `SELECT product_id, product_name, COALESCE(sku, 'SKU-' || product_id) AS sku,
              COALESCE(description, product_name || ' for Stockroom commercial wholesale fulfillment.') AS description
       FROM public.products
       WHERE org_id = $1
       ORDER BY product_id`,
      [orgId],
    );

    if (allProductsRes.rows.length > 0) {
      const prodVectors = await embedWithCloudflare(
        allProductsRes.rows.map((r) => `${r.sku} ${r.product_name}: ${r.description}`),
        envVars,
      );
      for (let i = 0; i < allProductsRes.rows.length; i += 1) {
        const vecLiteral = `[${prodVectors[i].join(",")}]`;
        await client.query(
          `UPDATE public.products
           SET sku = $3,
               description = $4,
               description_embedding = $5::vector
           WHERE org_id = $1 AND product_id = $2`,
          [
            orgId,
            allProductsRes.rows[i].product_id,
            allProductsRes.rows[i].sku,
            allProductsRes.rows[i].description,
            vecLiteral,
          ],
        );
      }
    }

    // Load policy documents & passages atomically.
    let offset = 0;
    for (const doc of docs) {
      await client.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title, version, updated_at)
         VALUES ($1, $2, $3, 1, NOW())
         ON CONFLICT (org_id, document_id) DO UPDATE SET
           title = EXCLUDED.title,
           version = policy_documents.version + 1,
           updated_at = NOW()`,
        [orgId, doc.documentId, doc.title],
      );
      await client.query(
        `DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2`,
        [orgId, doc.documentId],
      );
      for (const passage of doc.passages) {
        const vecLiteral = `[${passageVectors[offset].join(",")}]`;
        offset += 1;
        await client.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, updated_at)
           VALUES ($1, $2, $3, $4, $5::vector, NOW())`,
          [orgId, doc.documentId, passage.line, passage.content, vecLiteral],
        );
      }
    }

    await client.query("COMMIT");
    console.log(
      `[${companyKey}] Loaded ${docs.length} documents (${allPassageTexts.length} passages) and ${allProductsRes.rows.length} product embeddings for org ${orgId}.`,
    );
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

async function main() {
  const envVars = loadEnv();
  const targets = getTenantTargets(envVars);
  const alphaOrgId = envVars.SEED_ALPHA_ORG_ID || DEFAULT_ALPHA_ORG_ID;
  const betaOrgId = envVars.SEED_BETA_ORG_ID || DEFAULT_BETA_ORG_ID;

  if (!targets.shared || !targets.enterprise) {
    throw new Error("TENANT_DATABASE_URLS must include both `shared=` and `enterprise=` URLs.");
  }

  await seedCompany(targets.shared, "alpha-shared", "alpha-shared", alphaOrgId, envVars);
  await seedCompany(targets.enterprise, "beta-enterprise", "beta-enterprise", betaOrgId, envVars);
}

main().catch((err) => {
  console.error("Embed script error:", err.message);
  process.exitCode = 1;
});
