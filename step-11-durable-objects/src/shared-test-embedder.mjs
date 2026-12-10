export const EMBEDDING_DIMENSIONS = 1024;

const SYNONYM_CANONICAL = {
  discount: ["discount", "markdown", "rebate", "percent", "percentage", "off", "promo", "price"],
  customer: ["customer", "customers", "client", "clients", "buyer", "buyers", "account", "accounts", "new", "first", "first-time", "retail"],
  return: ["return", "returns", "returned", "refund", "refunded", "refunds", "exchange", "rma", "window"],
  opened: ["opened", "open", "unsealed", "broken", "used"],
  unopened: ["unopened", "sealed", "factory-sealed", "intact", "unused", "original", "packaging", "unit", "units", "item", "items"],
  restocking: ["restocking", "fee", "charge", "deduction", "window", "days"],
  defective: ["defective", "damaged", "broken", "doa", "faulty", "sensor"],
  credit: ["credit", "net", "invoice", "invoices", "billing", "payment", "pay", "terms", "overdue", "late", "net-15", "net-30", "net-60"],
  prepaid: ["prepaid", "upfront", "advance", "prepay"],
  approval: ["approval", "approve", "manager", "director", "authorize", "exception"],
  vaccine: ["vaccine", "vaccines", "biologic", "biopharma", "medical", "pharma", "pharmaceutical", "vial", "vials"],
  cold: ["cold", "chill", "chilled", "cool", "cooler", "insulated", "refrigerated", "thermal", "frozen", "temp", "temperature", "cold-chain", "cold-storage"],
  storage: ["storage", "carrier", "box", "crate", "transport", "shipping", "ship", "freight", "transit"],
  barcode: ["barcode", "scanner", "label", "printer", "thermal"],
  warehouse: ["warehouse", "pallet", "rack", "inventory", "stockroom"],
  enterprise: ["enterprise", "hospital", "hospitals", "distributor", "distributors", "clinic", "healthcare"],
};

const REVERSE_SYNONYM = new Map();
for (const [canonical, variants] of Object.entries(SYNONYM_CANONICAL)) {
  for (const variant of variants) {
    const existing = REVERSE_SYNONYM.get(variant) ?? [];
    existing.push(canonical);
    REVERSE_SYNONYM.set(variant, existing);
  }
}

function fnv1a(text, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

const STOPWORDS = new Set([
  "a", "an", "and", "are", "be", "can", "do", "for", "from", "how", "i", "in", "is",
  "it", "many", "may", "must", "of", "on", "or", "our", "the", "this", "to", "what",
  "when", "which", "with", "within", "would", "you", "your",
]);

function addWeightedFeature(vec, feature, weight) {
  const h1 = fnv1a(feature, 2166136261);
  const h2 = fnv1a(feature, 0x9e3779b9);
  const idx1 = h1 % EMBEDDING_DIMENSIONS;
  const idx2 = h2 % EMBEDDING_DIMENSIONS;
  const sign1 = (h1 & 1) === 0 ? 1 : -1;
  const sign2 = (h2 & 1) === 0 ? 1 : -1;
  vec[idx1] += weight * sign1;
  vec[idx2] += weight * 0.5 * sign2;
}

export function testEmbedText(text) {
  const normalized = String(text ?? "")
    .toLowerCase()
    .replace(/([a-z]+)-(\d+)/g, "$1 $2 $1-$2")
    .replace(/[^a-z0-9%.\s-]+/g, " ")
    .trim();

  const vec = new Float64Array(EMBEDDING_DIMENSIONS);
  if (!normalized) {
    vec[0] = 1;
    return Array.from(vec);
  }

  const rawTokens = normalized
    .split(/\s+/)
    .filter((token) => Boolean(token) && !STOPWORDS.has(token.replace(/^-+|-+$/g, "")));
  for (let i = 0; i < rawTokens.length; i += 1) {
    const clean = rawTokens[i].replace(/^-+|-+$/g, "");
    if (!clean) continue;

    addWeightedFeature(vec, `w:${clean}`, 1.0);

    const stem = clean.length > 4 && clean.endsWith("s") ? clean.slice(0, -1) : clean;
    if (stem !== clean) {
      addWeightedFeature(vec, `s:${stem}`, 0.9);
    }

    const canonicals = REVERSE_SYNONYM.get(clean) ?? REVERSE_SYNONYM.get(stem) ?? [];
    for (const c of canonicals) {
      addWeightedFeature(vec, `syn:${c}`, 3.0);
    }

    if (i > 0) {
      addWeightedFeature(vec, `bi:${rawTokens[i - 1]}_${clean}`, 0.7);
    }

    if (clean.length >= 4) {
      for (let j = 0; j <= clean.length - 4; j += 1) {
        addWeightedFeature(vec, `c4:${clean.slice(j, j + 4)}`, 0.12);
      }
    }
  }

  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq) || 1;
  return Array.from(vec, (v) => Number((v / norm).toFixed(6)));
}

export function testEmbedTexts(texts) {
  return texts.map((t) => testEmbedText(t));
}
