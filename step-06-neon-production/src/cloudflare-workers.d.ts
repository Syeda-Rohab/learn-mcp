
interface Env {
  HYPERDRIVE: Hyperdrive;
  DATABASE_URL: string;
  BETTER_AUTH_SECRET: string;
  NOTES: KVNamespace;
  learn_mcp_step_04_auth: D1Database;
}

declare module "cloudflare:workers" {
  export const env: Env;
}
