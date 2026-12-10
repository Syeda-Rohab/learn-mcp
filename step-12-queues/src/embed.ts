import { env } from "cloudflare:workers";
import { testEmbedText, EMBEDDING_DIMENSIONS as SHARED_DIM } from "./shared-test-embedder.mjs";

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = SHARED_DIM;
export const DEFAULT_SIMILARITY_THRESHOLD = 0.55;
export { testEmbedText };

export interface AiRunLike {
  run(
    model: string,
    input: { text: string[] },
  ): Promise<{ data?: unknown }>;
}

export interface EmbedOptions {
  ai?: AiRunLike;
  useTestEmbedder?: boolean;
}

export function assertValidVector(vector: unknown, index: number): number[] {
  if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
    const actualLen = Array.isArray(vector) ? vector.length : typeof vector;
    throw new Error(
      `Embedding validation failed at index ${index}: expected ${EMBEDDING_DIMENSIONS} numbers from ${EMBEDDING_MODEL}, got ${actualLen}.`,
    );
  }
  const numbers: number[] = new Array(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const value = Number(vector[i]);
    if (!Number.isFinite(value)) {
      throw new Error(
        `Embedding validation failed at index ${index}[${i}]: non-finite value.`,
      );
    }
    numbers[i] = value;
  }
  return numbers;
}

export function toPgVectorLiteral(vector: number[]): string {
  const checked = assertValidVector(vector, 0);
  return `[${checked.join(",")}]`;
}

export function shouldUseTestEmbedder(explicit?: boolean): boolean {
  if (typeof explicit === "boolean") {
    return explicit;
  }
  if (typeof process !== "undefined" && process.env?.USE_TEST_EMBEDDER === "1") {
    return true;
  }
  const workerEnv = env as unknown as { USE_TEST_EMBEDDER?: string };
  return workerEnv?.USE_TEST_EMBEDDER === "1";
}

/**
 * Generates 1,024-dimension embeddings using `@cf/baai/bge-m3` via Workers AI
 * (or the deterministic test embedder when `USE_TEST_EMBEDDER=1`).
 * Fails loudly unless every output vector has exactly 1,024 finite numbers.
 */
export async function embedTexts(
  texts: string[],
  options: EmbedOptions = {},
): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }

  if (shouldUseTestEmbedder(options.useTestEmbedder)) {
    return texts.map((text, idx) => assertValidVector(testEmbedText(text), idx));
  }

  const ai =
    options.ai ?? (env as unknown as { AI?: AiRunLike }).AI;
  if (!ai || typeof ai.run !== "function") {
    throw new Error(
      "Workers AI binding `AI` is missing. Configure `ai` in wrangler.jsonc or set USE_TEST_EMBEDDER=1 for offline tests.",
    );
  }

  const response = await ai.run(EMBEDDING_MODEL, { text: texts });
  const data = response?.data;
  if (!Array.isArray(data) || data.length !== texts.length) {
    throw new Error(
      `Embedding model ${EMBEDDING_MODEL} returned unexpected shape: expected ${texts.length} vectors, got ${Array.isArray(data) ? data.length : typeof data}.`,
    );
  }

  return data.map((vector, idx) => assertValidVector(vector, idx));
}

export async function embedOne(
  text: string,
  options: EmbedOptions = {},
): Promise<number[]> {
  const [vector] = await embedTexts([text], options);
  return assertValidVector(vector, 0);
}
