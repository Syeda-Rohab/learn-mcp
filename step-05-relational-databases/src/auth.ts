
import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";

export const auth = betterAuth({
  emailAndPassword: {
    enabled: true,
  },

  baseURL: "https://learn-mcp-step-05.syeda-rohab.workers.dev",
  logger: {
  level: "debug",
},

  secret: (env as typeof env & {
    BETTER_AUTH_SECRET: string;
  }).BETTER_AUTH_SECRET,

  database: env.learn_mcp_step_04_auth,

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
        "https://learn-mcp-step-05.syeda-rohab.workers.dev/mcp",
      resources: [
        "https://learn-mcp-step-05.syeda-rohab.workers.dev/mcp",
      ],
      clientRegistrationDefaultResources: [
        "https://learn-mcp-step-05.syeda-rohab.workers.dev/mcp",
      ],
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationDefaultApplicationType: "infer",
    }),

    organization({
      allowUserToCreateOrganization: true,
    }),
  ],
});
