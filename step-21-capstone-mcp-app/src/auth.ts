import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";

async function resolveDefaultOrgForUser(userId: string): Promise<string | undefined> {
  const row = await env.learn_mcp_step_21_auth
    .prepare(
      `SELECT o.id AS orgId
       FROM organization o
       INNER JOIN member m ON m.organizationId = o.id
       WHERE m.userId = ?
       ORDER BY CASE WHEN o.slug = ? THEN 0 ELSE 1 END, m.createdAt ASC
       LIMIT 1`,
    )
    .bind(userId, `user-${userId}`)
    .first<{ orgId: string }>();
  return row?.orgId;
}

const WORKER_BASE_URL = (
  (env as unknown as { BETTER_AUTH_URL?: string }).BETTER_AUTH_URL ??
  "https://learn-mcp-step-21.syedarohaba.workers.dev"
).replace(/\/$/, "");

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(hex.length / 2);
  const out = new Uint8Array(buf);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function pbkdf2Hex(password: string, salt: Uint8Array<ArrayBuffer>): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: 100_000 },
    key,
    256,
  );
  return toHex(bits);
}

export const auth = betterAuth({
  emailAndPassword: {
    enabled: true,
    password: {
      // Native Web Crypto PBKDF2 stays well under Cloudflare Workers Free 10ms CPU limit
      async hash(password) {
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const derived = await pbkdf2Hex(password, salt);
        return `pbkdf2:${toHex(salt)}:${derived}`;
      },
      async verify({ hash, password }) {
        const parts = hash.split(":");
        if (parts.length !== 3 || parts[0] !== "pbkdf2") return false;
        const salt = fromHex(parts[1]);
        const actual = await pbkdf2Hex(password, salt);
        if (actual.length !== parts[2].length) return false;
        let diff = 0;
        for (let i = 0; i < actual.length; i += 1) {
          diff |= actual.charCodeAt(i) ^ parts[2].charCodeAt(i);
        }
        return diff === 0;
      },
    },
  },

  baseURL: WORKER_BASE_URL,

  secret: (env as typeof env & {
    BETTER_AUTH_SECRET: string;
  }).BETTER_AUTH_SECRET,

  database: env.learn_mcp_step_21_auth,

  disabledPaths: ["/token"],

  databaseHooks: {
    user: {
      create: {
        async after(user) {
          await auth.api.createOrganization({
            body: {
              name: `${user.name}'s Company`,
              slug: `user-${user.id}`,
              userId: user.id,
            },
          });
        },
      },
    },
  },

  plugins: [
    jwt({ disableSettingJwtHeader: true }),

    mcp({
      loginPage: "/sign-in",
      consentPage: "/consent",
      resource: `${WORKER_BASE_URL}/mcp`,
      resources: [`${WORKER_BASE_URL}/mcp`],
      clientRegistrationDefaultResources: [`${WORKER_BASE_URL}/mcp`],
      scopes: [
        "openid",
        "profile",
        "email",
        "offline_access",
        "mcp:read",
        "mcp:write",
        "mcp:admin",
      ],
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationDefaultApplicationType: "infer",
      postLogin: {
        page: "/select-org",
        shouldRedirect: async ({ user, session, isContinuation }) => {
          const countRow = await env.learn_mcp_step_21_auth
            .prepare(`SELECT COUNT(*) AS cnt FROM member WHERE userId = ?`)
            .bind(user.id)
            .first<{ cnt: number }>();

          if ((countRow?.cnt ?? 0) <= 1) {
            return false;
          }

          if (!isContinuation) {
            return true;
          }

          const activeOrgId = session.activeOrganizationId
            ? String(session.activeOrganizationId)
            : "";
          if (!activeOrgId) {
            return true;
          }

          const membership = await env.learn_mcp_step_21_auth
            .prepare(
              `SELECT id FROM member WHERE userId = ? AND organizationId = ?`,
            )
            .bind(user.id, activeOrgId)
            .first<{ id: string }>();

          return !membership;
        },
        consentReferenceId: async ({ user, session }) => {
          const activeOrgId = session.activeOrganizationId
            ? String(session.activeOrganizationId)
            : "";
          if (activeOrgId) {
            const membership = await env.learn_mcp_step_21_auth
              .prepare(
                `SELECT id FROM member WHERE userId = ? AND organizationId = ?`,
              )
              .bind(user.id, activeOrgId)
              .first<{ id: string }>();
            if (membership) return activeOrgId;
          }
          return resolveDefaultOrgForUser(user.id);
        },
      },
      customAccessTokenClaims: async ({ user, referenceId }) => {
        if (!user?.id) return {};
        const orgId = referenceId || (await resolveDefaultOrgForUser(user.id));
        return orgId ? { org_id: orgId } : {};
      },
    }),

    organization({
      allowUserToCreateOrganization: true,
    }),
  ],
});
