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
    vars[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
  return vars;
}

function loadEnv() {
  const cwd = process.cwd();
  return {
    ...parseEnvFile(path.join(cwd, ".dev.vars")),
    ...parseEnvFile(path.join(cwd, ".env")),
    ...process.env,
  };
}

function cosineSimilarity(a, b) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / ((Math.sqrt(normA) * Math.sqrt(normB)) || 1);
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

function loadLocalPolicies() {
  const corpus = { "alpha-shared": [], "beta-enterprise": [] };
  for (const company of Object.keys(corpus)) {
    const dir = path.join(process.cwd(), "policies", company);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    for (const file of files) {
      const passages = parsePolicyPassages(fs.readFileSync(path.join(dir, file), "utf8"));
      for (const p of passages) {
        corpus[company].push({ document: file, line: p.line, content: p.content });
      }
    }
  }
  return corpus;
}

const LOCAL_PRODUCTS = [
  {
    company: "alpha-shared",
    sku: "SKU-4471-B",
    product_name: "Insulated Vaccine Cooler Box SKU-4471-B",
    description:
      "Portable cold-chain insulated vaccine carrier box keeping biopharma vials refrigerated at 2C to 8C during transit.",
  },
  {
    company: "alpha-shared",
    sku: "SKU-2104-A",
    product_name: "Wireless Thermal Barcode Printer SKU-2104-A",
    description:
      "Rechargeable handheld warehouse shipping label and barcode receipt printer for fast stockroom dispatch.",
  },
  {
    company: "alpha-shared",
    sku: "SKU-17",
    product_name: "Sample Widget",
    description: "Stockroom commercial product stocked for standard wholesale order fulfillment.",
  },
  {
    company: "beta-enterprise",
    sku: "SKU-8830-C",
    product_name: "Digital Cold-Chain Temperature Logger SKU-8830-C",
    description:
      "Continuous cryogenic and refrigerated warehouse probe logger tracking multi-year hospital cold-storage compliance.",
  },
  {
    company: "beta-enterprise",
    sku: "SKU-1",
    product_name: "Sample Widget",
    description: "Stockroom commercial product stocked for standard wholesale order fulfillment.",
  },
];

async function embedBatch(texts, useReal, envVars) {
  if (!useReal) {
    const { testEmbedTexts } = await import("../src/shared-test-embedder.mjs");
    return testEmbedTexts(texts);
  }
  if (envVars.WORKERS_AI_API_TOKEN && envVars.CLOUDFLARE_ACCOUNT_ID) {
    const url = `https://api.cloudflare.com/client/v4/accounts/${envVars.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/baai/bge-m3`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${envVars.WORKERS_AI_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: texts }),
    });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(`Workers AI error: ${JSON.stringify(json)}`);
    return json.result.data;
  }
  if (envVars.EMBED_WORKER_URL && envVars.BETTER_AUTH_SECRET) {
    const res = await fetch(envVars.EMBED_WORKER_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-migration-secret": envVars.BETTER_AUTH_SECRET,
      },
      body: JSON.stringify({ text: texts }),
    });
    if (!res.ok) throw new Error(`Worker /embed error (${res.status}): ${await res.text()}`);
    const json = await res.json();
    return json.data;
  }
  throw new Error("Real eval requires WORKERS_AI_API_TOKEN + CLOUDFLARE_ACCOUNT_ID or EMBED_WORKER_URL + BETTER_AUTH_SECRET.");
}

async function main() {
  const envVars = loadEnv();
  const useReal = process.argv.includes("--real") && envVars.USE_TEST_EMBEDDER !== "1";
  const evalSet = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "evals", "retrieval.json"), "utf8"),
  );
  const threshold = Number(process.env.SIMILARITY_THRESHOLD || evalSet.similarityThreshold);
  const corpus = loadLocalPolicies();

  const allPassages = [...corpus["alpha-shared"], ...corpus["beta-enterprise"]];
  const policyTexts = [
    ...allPassages.map((p) => p.content),
    ...evalSet.policyQuestions.map((q) => q.question),
  ];
  const policyEmbeddings = await embedBatch(policyTexts, useReal, envVars);
  const passageVectors = policyEmbeddings.slice(0, allPassages.length);
  const questionVectors = policyEmbeddings.slice(allPassages.length);

  let offset = 0;
  for (const item of corpus["alpha-shared"]) {
    item.vector = passageVectors[offset++];
  }
  for (const item of corpus["beta-enterprise"]) {
    item.vector = passageVectors[offset++];
  }

  let answerableTotal = 0;
  let answerableHitsTop3 = 0;
  let abstainTotal = 0;
  let abstainCorrect = 0;
  let minHitSimilarity = 1;
  let maxAbstainSimilarity = 0;

  console.log(`\n=== Retrieval Evaluation (${useReal ? "REAL @cf/baai/bge-m3" : "CI Deterministic Test Embedder"}, threshold=${threshold}) ===\n`);

  for (let i = 0; i < evalSet.policyQuestions.length; i += 1) {
    const q = evalSet.policyQuestions[i];
    const qVec = questionVectors[i];
    const companyPassages = corpus[q.company] ?? [];
    const ranked = companyPassages
      .map((p) => ({
        document: p.document,
        line: p.line,
        content: p.content,
        similarity: Number(cosineSimilarity(qVec, p.vector).toFixed(4)),
      }))
      .sort((a, b) => b.similarity - a.similarity);

    const qualified = ranked.filter((r) => r.similarity >= threshold).slice(0, 3);
    const bestSim = ranked[0]?.similarity ?? 0;

    if (q.expectedAction === "abstain") {
      abstainTotal += 1;
      maxAbstainSimilarity = Math.max(maxAbstainSimilarity, bestSim);
      const passed = qualified.length === 0;
      if (passed) abstainCorrect += 1;
      console.log(
        `[${passed ? "PASS" : "FAIL"}] ${q.id} (abstain): topSim=${bestSim}, returned=${qualified.length}`,
      );
    } else {
      answerableTotal += 1;
      const expectedMatch = qualified.find(
        (m) => m.document === q.expectedDocument && m.line === q.expectedLine,
      );
      if (expectedMatch) {
        answerableHitsTop3 += 1;
        minHitSimilarity = Math.min(minHitSimilarity, expectedMatch.similarity);
      }
      console.log(
        `[${expectedMatch ? "PASS" : "FAIL"}] ${q.id}: expected=${q.expectedDocument}:${q.expectedLine}, top1=${ranked[0]?.document}:${ranked[0]?.line} (sim=${bestSim})`,
      );
    }
  }

  // Compare semantic-only vs hybrid search on product codes + semantic product queries.
  const prodInputs = [
    ...LOCAL_PRODUCTS.map((p) => `${p.sku} ${p.product_name}: ${p.description}`),
    ...evalSet.productCodeQuestions.map((p) => p.query),
    ...evalSet.productSemanticQuestions.map((p) => p.query),
  ];
  const prodEmbeddings = await embedBatch(prodInputs, useReal, envVars);
  const prodVectors = prodEmbeddings.slice(0, LOCAL_PRODUCTS.length);
  const prodCodeVecs = prodEmbeddings.slice(
    LOCAL_PRODUCTS.length,
    LOCAL_PRODUCTS.length + evalSet.productCodeQuestions.length,
  );
  const prodSemVecs = prodEmbeddings.slice(
    LOCAL_PRODUCTS.length + evalSet.productCodeQuestions.length,
  );

  let codeSemanticHits = 0;
  let codeHybridHits = 0;
  for (let i = 0; i < evalSet.productCodeQuestions.length; i += 1) {
    const pq = evalSet.productCodeQuestions[i];
    const qVec = prodCodeVecs[i];
    const companyProds = LOCAL_PRODUCTS.map((p, idx) => ({ ...p, vector: prodVectors[idx] })).filter(
      (p) => p.company === pq.company,
    );

    const semTop1 = [...companyProds].sort(
      (a, b) => cosineSimilarity(qVec, b.vector) - cosineSimilarity(qVec, a.vector),
    )[0];
    const semSim = cosineSimilarity(qVec, semTop1.vector);
    if (semTop1.sku === pq.expectedSku && semSim >= threshold) {
      codeSemanticHits += 1;
    }

    const hybridTop1 = [...companyProds].sort((a, b) => {
      const score = (p) => {
        const s = cosineSimilarity(qVec, p.vector);
        const exact = p.sku.toLowerCase() === pq.query.trim().toLowerCase() ? 0.65 : 0;
        return s + exact;
      };
      return score(b) - score(a);
    })[0];
    if (hybridTop1.sku === pq.expectedSku) {
      codeHybridHits += 1;
    }
  }

  let prodSemHits = 0;
  for (let i = 0; i < evalSet.productSemanticQuestions.length; i += 1) {
    const pq = evalSet.productSemanticQuestions[i];
    const qVec = prodSemVecs[i];
    const companyProds = LOCAL_PRODUCTS.map((p, idx) => ({ ...p, vector: prodVectors[idx] })).filter(
      (p) => p.company === pq.company,
    );
    const top1 = [...companyProds].sort(
      (a, b) => cosineSimilarity(qVec, b.vector) - cosineSimilarity(qVec, a.vector),
    )[0];
    if (top1.sku === pq.expectedSku) prodSemHits += 1;
  }

  console.log("\n=== Summary ===");
  console.log(`Found in top-3 (policy): ${answerableHitsTop3}/${answerableTotal}`);
  console.log(`Correct abstentions:     ${abstainCorrect}/${abstainTotal}`);
  console.log(`Similarity margin:       minHit=${minHitSimilarity.toFixed(4)} vs maxAbstain=${maxAbstainSimilarity.toFixed(4)}`);
  console.log(`Product code (semantic): ${codeSemanticHits}/${evalSet.productCodeQuestions.length}`);
  console.log(`Product code (hybrid):   ${codeHybridHits}/${evalSet.productCodeQuestions.length}`);
  console.log(`Product semantic query:  ${prodSemHits}/${evalSet.productSemanticQuestions.length}`);

  if (
    answerableHitsTop3 < answerableTotal ||
    abstainCorrect < abstainTotal ||
    codeHybridHits < evalSet.productCodeQuestions.length ||
    prodSemHits < evalSet.productSemanticQuestions.length
  ) {
    console.error("\nRetrieval evaluation FAILED below required threshold.");
    process.exitCode = 1;
  } else {
    console.log("\nRetrieval evaluation PASSED.");
  }
}

main().catch((err) => {
  console.error("Eval error:", err.message);
  process.exitCode = 1;
});
