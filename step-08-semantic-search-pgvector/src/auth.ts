import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";

async function resolveDefaultOrgForUser(userId: string): Promise<string | undefined> {
  const row = await env.learn_mcp_step_08_auth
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

export const auth = betterAuth({
  emailAndPassword: {
    enabled: true,
  },

  baseURL: "https://learn-mcp-step-08.syeda-rohab.workers.dev",

  secret: (env as typeof env & {
    BETTER_AUTH_SECRET: string;
  }).BETTER_AUTH_SECRET,

  database: env.learn_mcp_step_08_auth,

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
      resource:
        "https://learn-mcp-step-08.syeda-rohab.workers.dev/mcp",
      resources: [
        "https://learn-mcp-step-08.syeda-rohab.workers.dev/mcp",
      ],
      clientRegistrationDefaultResources: [
        "https://learn-mcp-step-08.syeda-rohab.workers.dev/mcp",
      ],
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationDefaultApplicationType: "infer",
      postLogin: {
        page: "/select-org",
        shouldRedirect: async ({ user, session, isContinuation }) => {
          const countRow = await env.learn_mcp_step_08_auth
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

          const membership = await env.learn_mcp_step_08_auth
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
            const membership = await env.learn_mcp_step_08_auth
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
