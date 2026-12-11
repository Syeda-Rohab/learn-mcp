import { McpServer, readRequestBody } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { getMigrations } from "better-auth/db/migration";
import { requireMcpAuth } from "@better-auth/mcp";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { auth } from "./auth";
import { emitToolTelemetry, withSpan } from "./observability";
import {
  checkToolScopeChallenge,
  createDestructiveStateCodec,
  emitAuditLog,
  insufficientScopeHttpResponse,
  MAX_MCP_BODY_BYTES,
  redactSecrets,
  verifyTokenClaimsForServer,
} from "./security";
import { registerCompanyTools } from "./company";
import {
  enforceCompanyBillingQuota,
  handleStripeWebhookRequest,
  registerBillingTools,
  renderLegalPage,
  renderTestCheckoutHtml,
  signHmacHex,
  signTestCheckoutUrlToken,
  type BillingDeps,
  type PlanId,
} from "./billing";
import { registerDraftTools } from "./drafts";
import { embedTexts } from "./embed";
import {
  EVENTS_DLQ_NAME,
  EVENTS_QUEUE_NAME,
  handleEventsQueueBatch,
  registerEventsExtensionAndTools,
  type EventQueueBatchLike,
} from "./events";
import {
  handleImportQueueBatch,
  registerImportTools,
  type ImportBatchMessage,
  type QueueBatchLike,
} from "./imports";
import { registerNotesAndPrompts } from "./notes";
import { registerPolicyTools } from "./policies";
import { registerReportTools } from "./reports";
import { registerSalesTools } from "./sales";
import { registerSkillsExtension } from "./skills";
import { registerTaskExtensionAndTools } from "./tasks";
import {
  resolveTenantContext,
  type TenantContext,
} from "./tenant";
import { resolveTenantTier } from "./tenantRouter";
export { GenerateSalesReportWorkflow } from "./reports";
export { CompanyMeter } from "./companyMeter";
export { UserState } from "./userState";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) =>
    ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[char]!,
  );
}

const WORKER_BASE_URL = (
  (env as unknown as { BETTER_AUTH_URL?: string }).BETTER_AUTH_URL ??
  "https://learn-mcp-step-20.workers.dev"
).replace(/\/$/, "");

function getBillingDeps(): BillingDeps {
  const e = env as unknown as {
    learn_mcp_step_20_auth: D1Database;
    NOTES: KVNamespace;
    COMPANY_METER?: DurableObjectNamespace;
    HYPERDRIVE?: Hyperdrive;
    HYPERDRIVE_ENTERPRISE?: Hyperdrive;
    SHARED_DATABASE_URL?: string;
    ENTERPRISE_DATABASE_URL?: string;
    STRIPE_SECRET_KEY?: string;
    STRIPE_WEBHOOK_SECRET?: string;
    REQUEST_STATE_HMAC_SECRET?: string;
    BETTER_AUTH_SECRET?: string;
    BETTER_AUTH_URL?: string;
    DIRECTORY_MODE?: string;
  };
  return {
    authDb: e.learn_mcp_step_20_auth,
    kv: e.NOTES,
    companyMeter: e.COMPANY_METER,
    hyperdriveBindings: {
      HYPERDRIVE: e.HYPERDRIVE,
      HYPERDRIVE_ENTERPRISE: e.HYPERDRIVE_ENTERPRISE,
      SHARED_DATABASE_URL: e.SHARED_DATABASE_URL,
      ENTERPRISE_DATABASE_URL: e.ENTERPRISE_DATABASE_URL,
    },
    stripeSecretKey: e.STRIPE_SECRET_KEY,
    stripeWebhookSecret: e.STRIPE_WEBHOOK_SECRET,
    hmacSecret: e.REQUEST_STATE_HMAC_SECRET || e.BETTER_AUTH_SECRET,
    workerBaseUrl: WORKER_BASE_URL,
    directoryMode: e.DIRECTORY_MODE,
  };
}

function createServer({
  authInfo,
}: { authInfo?: { extra?: Record<string, unknown> } } = {}) {
  // Resolve and cache TenantContext per MCP request after checking D1 membership & role.
  let cachedContextPromise: Promise<TenantContext> | null = null;
  const resolveCtx = () => {
    if (!cachedContextPromise) {
      const userId = String(authInfo?.extra?.userId ?? "");
      const tokenOrgId = authInfo?.extra?.orgId
        ? String(authInfo.extra.orgId)
        : undefined;

      cachedContextPromise = resolveTenantContext({
        userId,
        tokenOrgId,
        authDb: env.learn_mcp_step_20_auth,
        resolveTier: (orgId) =>
          resolveTenantTier(orgId, {
            kv: env.NOTES,
            sharedHyperdrive: (env as { HYPERDRIVE?: Hyperdrive }).HYPERDRIVE,
            sharedConnectionString: (env as { SHARED_DATABASE_URL?: string })
              .SHARED_DATABASE_URL,
          }),
      });
    }
    return cachedContextPromise;
  };

  const hmacSecret =
    (env as typeof env & { REQUEST_STATE_HMAC_SECRET?: string; BETTER_AUTH_SECRET?: string })
      .REQUEST_STATE_HMAC_SECRET ||
    (env as typeof env & { BETTER_AUTH_SECRET?: string }).BETTER_AUTH_SECRET;

  const codec = createDestructiveStateCodec({
    secret: hmacSecret,
    resolveBindingContext: async () => {
      const c = await resolveCtx();
      return {
        orgId: c.orgId,
        userId: c.userId,
        toolName: "",
        argsHash: "",
      };
    },
  });

  const server = new McpServer(
    {
      name: "stockroom-assistant",
      version: "1.0.0",
    },
    {
      requestState: {
        verify: codec.verifyFromServerContext,
      },
      maxToolInputElements: 2000,
    },
  );

  registerNotesAndPrompts(server, resolveCtx, { confirmationCodec: codec });
  registerSalesTools(server, resolveCtx, { confirmationCodec: codec });
  registerDraftTools(server, resolveCtx, { confirmationCodec: codec });
  registerImportTools(server, resolveCtx, { confirmationCodec: codec });
  registerReportTools(server, resolveCtx);
  registerTaskExtensionAndTools(server, resolveCtx, { confirmationCodec: codec });
  registerEventsExtensionAndTools(server, resolveCtx);
  registerCompanyTools(server, resolveCtx, { confirmationCodec: codec });
  registerPolicyTools(server, resolveCtx);
  registerSkillsExtension(server, resolveCtx);
  registerBillingTools(server, resolveCtx, {
    ...getBillingDeps(),
    confirmationCodec: codec,
  });

  return server;
}

const handler = createMcpHandler(createServer, {
  legacy: "stateless",
});

const RESOURCE_URL = `${WORKER_BASE_URL}/mcp`;

const protectedHandler = requireMcpAuth(
  auth,
  async (request, claims) => {
    const tokenCheck = verifyTokenClaimsForServer(claims as Record<string, unknown>, {
      expectedIssuer: `${WORKER_BASE_URL}/api/auth`,
      expectedAudience: RESOURCE_URL,
    });

    if (!tokenCheck.ok) {
      emitAuditLog({
        orgId: "unknown",
        actorId: String(claims?.sub ?? "unknown"),
        actorType: "user",
        role: "unknown",
        tool: "http.mcp",
        outcome: "denied",
        durationMs: 0,
        requestId: crypto.randomUUID(),
        reason: tokenCheck.error,
      });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32001, message: tokenCheck.error },
          id: null,
        }),
        {
          status: 401,
          headers: {
            "Content-Type": "application/json",
            "WWW-Authenticate": `Bearer resource="${RESOURCE_URL}", error="invalid_token"`,
          },
        },
      );
    }

    const bodyCheck = await readRequestBody(
      request.clone() as unknown as globalThis.Request,
      MAX_MCP_BODY_BYTES,
    );
    if ("tooLarge" in bodyCheck && bodyCheck.tooLarge) {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32600, message: "MCP request payload exceeds 1 MiB safety limit." },
          id: null,
        }),
        { status: 413, headers: { "Content-Type": "application/json" } },
      );
    }

    // Never pass the caller's raw bearer token downstream into tools or external webhooks.
    const safeAuthInfo = {
      token: "",
      clientId: tokenCheck.clientId,
      scopes: tokenCheck.scopes,
      extra: {
        userId: tokenCheck.userId,
        orgId: tokenCheck.orgId,
      },
    };

    const calledTools: string[] = [];
    const traceId = crypto.randomUUID();
    const mcpStarted = Date.now();
    const billingDeps = getBillingDeps();

    try {
      const parsed = JSON.parse(bodyCheck.text) as
        | { id?: unknown; method?: unknown; params?: { name?: unknown } }
        | Array<{ id?: unknown; method?: unknown; params?: { name?: unknown } }>;
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      const strictScopes =
        (env as typeof env & { STRICT_SCOPES?: string }).STRICT_SCOPES === "true";

      for (const msg of messages) {
        if (msg?.method === "tools/call" && typeof msg.params?.name === "string") {
          calledTools.push(msg.params.name);
          const challenge = await checkToolScopeChallenge(msg.params.name, safeAuthInfo, {
            strictScopes,
          });
          if (challenge) {
            emitAuditLog({
              orgId: tokenCheck.orgId ?? "unassigned",
              actorId: tokenCheck.userId,
              actorType: "user",
              role: "oauth",
              tool: msg.params.name,
              outcome: "denied",
              durationMs: 0,
              requestId: crypto.randomUUID(),
              reason: `Insufficient scope for ${msg.params.name}`,
            });
            emitToolTelemetry({
              traceId,
              tool: msg.params.name,
              orgId: tokenCheck.orgId ?? "unassigned",
              actorId: tokenCheck.userId,
              role: "oauth",
              durationMs: Date.now() - mcpStarted,
              result: "error",
              errorType: "insufficient_scope",
            });
            return insufficientScopeHttpResponse(challenge, RESOURCE_URL);
          }

          const ctx = await resolveTenantContext({
            userId: tokenCheck.userId,
            tokenOrgId: tokenCheck.orgId,
            authDb: env.learn_mcp_step_20_auth,
            resolveTier: (orgId) =>
              resolveTenantTier(orgId, {
                kv: env.NOTES,
                sharedHyperdrive: (env as { HYPERDRIVE?: Hyperdrive }).HYPERDRIVE,
                sharedConnectionString: (env as { SHARED_DATABASE_URL?: string })
                  .SHARED_DATABASE_URL,
              }),
          });
          const quota = await enforceCompanyBillingQuota(ctx, msg.params.name, billingDeps);
          if (!quota.allowed) {
            emitAuditLog({
              orgId: ctx.orgId,
              actorId: ctx.userId,
              actorType: "user",
              role: ctx.role,
              tool: msg.params.name,
              outcome: "denied",
              durationMs: Date.now() - mcpStarted,
              requestId: crypto.randomUUID(),
              reason: quota.meter.reason ?? "monthly_limit_exceeded",
            });
            emitToolTelemetry({
              traceId,
              tool: msg.params.name,
              orgId: ctx.orgId,
              actorId: ctx.userId,
              role: ctx.role,
              durationMs: Date.now() - mcpStarted,
              result: "error",
              errorType: quota.meter.reason ?? "monthly_limit_exceeded",
            });
            return Response.json(
              {
                jsonrpc: "2.0",
                id: (msg.id as string | number | null | undefined) ?? null,
                result: quota.toolResult,
              },
              { status: 200 },
            );
          }
        }
      }
    } catch {
      // Let MCP transport reject malformed JSON with standard JSON-RPC ParseError.
    }

    return withSpan(
      {
        span: "mcp.http.request",
        traceId,
        orgId: tokenCheck.orgId ?? "unassigned",
        actorId: tokenCheck.userId,
        attributes: {
          tools: calledTools.join(",") || "protocol",
        },
      },
      async () => {
        try {
          const resp = await handler.fetch(request, { authInfo: safeAuthInfo });
          for (const toolName of calledTools) {
            emitToolTelemetry({
              traceId,
              tool: toolName,
              orgId: tokenCheck.orgId ?? "unassigned",
              actorId: tokenCheck.userId,
              role: "oauth",
              durationMs: Date.now() - mcpStarted,
              result: resp.ok ? "ok" : "error",
              ...(resp.ok ? {} : { errorType: `http_${resp.status}` }),
            });
          }
          return resp;
        } catch (err) {
          for (const toolName of calledTools) {
            emitToolTelemetry({
              traceId,
              tool: toolName,
              orgId: tokenCheck.orgId ?? "unassigned",
              actorId: tokenCheck.userId,
              role: "oauth",
              durationMs: Date.now() - mcpStarted,
              result: "error",
              errorType: err instanceof Error ? err.name : "UnhandledError",
            });
          }
          throw err;
        }
      },
    );
  },
  {
    resource: RESOURCE_URL,
  },
);

export default {
  async fetch(request: Request) {
    const url = new URL(request.url);

    if (url.pathname === "/migrate" && request.method === "POST") {
      const secret = request.headers.get("x-migration-secret");
      const expected = (env as typeof env & { BETTER_AUTH_SECRET?: string })
        .BETTER_AUTH_SECRET;

      if (!secret || secret !== expected) {
        return new Response("Unauthorized", { status: 401 });
      }

      try {
        const { toBeCreated, toBeAdded, runMigrations } =
          await getMigrations(auth.options);

        await runMigrations();

        return Response.json({
          success: true,
          created: toBeCreated.map((t) => t.table),
          added: toBeAdded.map((t) => t.table),
        });
      } catch {
        return new Response("Migration failed", { status: 500 });
      }
    }

    if (url.pathname === "/embed" && request.method === "POST") {
      const secret = request.headers.get("x-migration-secret");
      const expected = (env as typeof env & { BETTER_AUTH_SECRET?: string })
        .BETTER_AUTH_SECRET;

      if (!secret || secret !== expected) {
        return new Response("Unauthorized", { status: 401 });
      }

      try {
        const body = (await request.json()) as { text?: unknown };
        if (
          !Array.isArray(body.text) ||
          body.text.length === 0 ||
          body.text.length > 50 ||
          body.text.some((item) => typeof item !== "string" || !item.trim())
        ) {
          return new Response("Body must contain { text: string[] } (1..50 items).", {
            status: 400,
          });
        }
        const vectors = await embedTexts(body.text as string[]);
        return Response.json({ model: "@cf/baai/bge-m3", dimensions: 1024, data: vectors });
      } catch (err) {
        return new Response(
          redactSecrets(err instanceof Error ? err.message : "Embedding failed"),
          { status: 500 },
        );
      }
    }

    if (
      url.pathname.startsWith("/api/auth/") ||
      url.pathname === "/api/auth" ||
      url.pathname.startsWith("/.well-known/")
    ) {
      return auth.handler(request);
    }

    if (url.pathname === "/sign-in") {
      return new Response(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in | Learn MCP</title>
<style>
*{box-sizing:border-box}
body{margin:0;font-family:Arial,sans-serif;background:#f3f7ff;color:#172554;min-height:100vh;display:grid;place-items:center;padding:20px}
.card{background:white;width:100%;max-width:430px;padding:38px;border-radius:20px;box-shadow:0 15px 45px #1e40af18}
.logo{font-size:25px;font-weight:800;color:#2563eb}
p{color:#64748b;line-height:1.5}
h1{margin:28px 0 8px;font-size:27px}
label{display:block;margin:17px 0 7px;font-size:14px;font-weight:600}
input{width:100%;padding:14px;border:1px solid #cbd5e1;border-radius:9px;font-size:15px}
button{width:100%;padding:14px;margin-top:22px;background:#2563eb;color:white;border:0;border-radius:9px;font-size:16px;font-weight:bold;cursor:pointer}
button:hover{background:#1d4ed8}
.switch{text-align:center;margin-top:20px;font-size:14px}
a{color:#2563eb;cursor:pointer}
#name{display:none}
#message{font-size:14px;color:#dc2626}
</style>
</head>
<body>
<div class="card">
<div class="logo">Learn MCP</div>
<h1 id="heading">Welcome back</h1>
<p id="sub">Sign in to continue to your workspace.</p>
<form id="form">
<div id="name">
<label>Your name</label>
<input id="username" autocomplete="name">
</div>
<label>Email address</label>
<input id="email" type="email" required autocomplete="email">
<label>Password</label>
<input id="password" type="password" required minlength="8" autocomplete="current-password">
<button id="submit">Sign in</button>
<p id="message"></p>
</form>
<div class="switch"><span id="switchText">New to Learn MCP?</span> <a id="toggle">Create account</a></div>
</div>
<script>
let signup=false;
const form=document.getElementById("form");
const nameBox=document.getElementById("name");
const heading=document.getElementById("heading");
const sub=document.getElementById("sub");
const submit=document.getElementById("submit");
const toggle=document.getElementById("toggle");
const message=document.getElementById("message");
toggle.onclick=()=>{
 signup=!signup;
 nameBox.style.display=signup?"block":"none";
 heading.textContent=signup?"Create your account":"Welcome back";
 sub.textContent=signup?"Join Learn MCP and create your workspace.":"Sign in to continue to your workspace.";
 submit.textContent=signup?"Create account":"Sign in";
 toggle.textContent=signup?"Sign in":"Create account";
 document.getElementById("switchText").textContent=signup?"Already have an account?":"New to Learn MCP?";
 document.getElementById("password").autocomplete=signup?"new-password":"current-password";
 message.textContent="";
};
form.onsubmit=async(e)=>{
 e.preventDefault();
 message.style.color="#2563eb";
 message.textContent="Please wait...";
 const body={email:document.getElementById("email").value,password:document.getElementById("password").value};
 const params=new URLSearchParams(location.search);
 const signedKeys=new Set(["sig","ba_param",...params.getAll("ba_param")]);
 const oauth_query=new URLSearchParams([...params].filter(([key])=>signedKeys.has(key))).toString();
 if(oauth_query)body.oauth_query=oauth_query;
 if(signup)body.name=document.getElementById("username").value;
 try{
  const response=await fetch("/api/auth/"+(signup?"sign-up/email":"sign-in/email"),{
   method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),credentials:"include"
  });
  const data=await response.json();
  if(!response.ok)throw new Error(data.message||"Authentication failed");
  message.style.color="#15803d";
  message.textContent=signup?"Account created! You can now sign in.":"Signed in successfully!";
  if(!signup && oauth_query && data.url){
   setTimeout(()=>location.href=data.url,500);
  }else if(!signup && !oauth_query){
   setTimeout(()=>location.href="/dashboard",1200);
  }
 }catch(error){
  message.style.color="#dc2626";
  message.textContent=error.message||"Something went wrong.";
 }
};
</script>
</body>
</html>`, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    if (url.pathname === "/consent" && request.method === "POST") {
      try {
        const form = await request.formData();
        const oauth_query = String(form.get("oauth_query") ?? "");
        const accept = form.get("accept") === "true";
        if (!oauth_query) {
          return new Response(
            "Missing OAuth request. Please restart the connection.",
            { status: 400 },
          );
        }
        const result = await auth.api.oauth2Consent({
          body: { accept, oauth_query },
          headers: request.headers,
        });
        if (result.url) return Response.redirect(result.url, 302);
        return new Response("The consent request could not be completed.", {
          status: 400,
        });
      } catch {
        return new Response(
          "The consent request is invalid or has expired. Please restart the connection.",
          { status: 400 },
        );
      }
    }

    if (url.pathname === "/consent" && request.method === "GET") {
      const params = new URL(request.url).searchParams;
      const signedKeys = new Set([
        "sig",
        "ba_param",
        ...params.getAll("ba_param"),
      ]);
      const oauth_query = new URLSearchParams(
        [...params].filter(([key]) => signedKeys.has(key)),
      ).toString();
      if (!oauth_query) {
        return new Response(
          "Missing OAuth request. Please restart the connection.",
          { status: 400 },
        );
      }

      const { secret } = await auth.$context;
      const valid = await verifyOAuthQueryParams(oauth_query, secret);
      if (!valid) {
        return new Response(
          "This consent request is invalid or has expired. Please restart the connection.",
          { status: 400 },
        );
      }

      try {
        const clientId = params.get("client_id");
        if (!clientId) {
          return new Response("The OAuth request is missing its client ID.", {
            status: 400,
          });
        }

        const client = await auth.api.getOAuthClientPublic({
          query: { client_id: clientId },
          headers: request.headers,
        });

        const clientName = escapeHtml(
          String(client.client_name ?? "An application"),
        );
        const scopes = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);
        const scopeItems = scopes.length
          ? scopes.map((scope) => `<li>${escapeHtml(scope)}</li>`).join("")
          : "<li>Basic account access</li>";

        const redirectUri = params.get("redirect_uri") ?? "";
        let redirectDestination = redirectUri;
        try {
          redirectDestination = new URL(redirectUri).host || redirectUri;
        } catch {}

        return new Response(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize | Learn MCP</title>
<style>
*{box-sizing:border-box}
body{margin:0;font-family:Arial,sans-serif;background:#f3f7ff;color:#172554;min-height:100vh;display:grid;place-items:center;padding:20px}
.card{background:#fff;width:100%;max-width:520px;padding:38px;border-radius:20px;box-shadow:0 15px 45px #1e40af18}
.logo{font-size:25px;font-weight:800;color:#2563eb}
h1{margin:28px 0 8px;font-size:27px}
p{color:#64748b;line-height:1.55}
.details{background:#f8faff;border:1px solid #dbeafe;border-radius:12px;padding:16px;margin:20px 0}
.details strong{color:#172554}
ul{padding-left:22px;color:#475569;line-height:1.9}
button{width:100%;padding:14px;margin-top:12px;border-radius:9px;font-size:15px;font-weight:700;cursor:pointer}
.allow{background:#2563eb;color:#fff;border:0}
.allow:hover{background:#1d4ed8}
.deny{background:#fff;color:#2563eb;border:1px solid #bfdbfe}
small{color:#64748b}
</style>
</head>
<body>
<main class="card">
<div class="logo">Learn MCP</div>
<h1>Authorize access</h1>
<p><strong>${clientName}</strong> is requesting permission to access your Learn MCP account.</p>
<section class="details">
<p><strong>Requested permissions</strong></p>
<ul>${scopeItems}</ul>
<p><strong>Return destination:</strong><br>${escapeHtml(redirectDestination)}</p>
</section>
<p>Only approve if you recognize this application and intended to connect it.</p>
<form method="POST" action="/consent">
<input type="hidden" name="oauth_query" value="${escapeHtml(oauth_query)}">
<button class="allow" type="submit" name="accept" value="true">Allow access</button>
<button class="deny" type="submit" name="accept" value="false">Deny</button>
</form>
<p><small>You can deny this request if you do not recognize the application.</small></p>
</main>
</body>
</html>`, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      } catch {
        return new Response(
          "Unable to load the requesting application. Please sign in and restart the connection.",
          { status: 400 },
        );
      }
    }

    if (url.pathname === "/select-org" && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        return new Response("Authentication required.", { status: 401 });
      }
      const form = await request.formData();
      const orgId = String(form.get("orgId") ?? "").trim();
      const oauth_query = String(form.get("oauth_query") ?? "");

      const membership = await env.learn_mcp_step_20_auth
        .prepare(`SELECT id FROM member WHERE userId = ? AND organizationId = ?`)
        .bind(session.user.id, orgId)
        .first<{ id: string }>();

      if (!membership) {
        return new Response("Forbidden: you do not belong to this company.", { status: 403 });
      }

      await env.learn_mcp_step_20_auth
        .prepare(`UPDATE session SET activeOrganizationId = ? WHERE id = ?`)
        .bind(orgId, session.session.id)
        .run();

      try {
        const continueReq = new Request(
          new URL("/api/auth/oauth2/continue", request.url),
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              cookie: request.headers.get("cookie") ?? "",
              origin: url.origin,
            },
            body: JSON.stringify({
              postLogin: true,
              oauth_query: oauth_query || undefined,
            }),
          },
        );
        const continueRes = await auth.handler(continueReq);
        const continueData = (await continueRes.json().catch(() => ({}))) as {
          url?: string;
          error_description?: string;
          message?: string;
        };
        if (continueRes.ok && continueData.url) {
          const nextUrl = continueData.url.startsWith("http")
            ? continueData.url
            : new URL(continueData.url, request.url).toString();
          const headers = new Headers({ Location: nextUrl });
          for (const cookie of continueRes.headers.getSetCookie?.() ?? []) {
            headers.append("Set-Cookie", cookie);
          }
          return new Response(null, { status: 302, headers });
        }
        return new Response(
          continueData.error_description ||
            continueData.message ||
            "Could not continue OAuth sign-in. Please restart the connection.",
          { status: 400 },
        );
      } catch (err) {
        return new Response(
          err instanceof Error
            ? `OAuth continuation failed: ${err.message}`
            : "Could not continue OAuth sign-in.",
          { status: 400 },
        );
      }
    }

    if (url.pathname === "/select-org" && request.method === "GET") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        return Response.redirect(new URL("/sign-in", request.url), 302);
      }

      const params = url.searchParams;
      const signedKeys = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
      const oauth_query = new URLSearchParams(
        [...params].filter(([key]) => signedKeys.has(key)),
      ).toString();

      const orgs = await env.learn_mcp_step_20_auth
        .prepare(
          `SELECT o.id AS orgId, o.name AS name, m.role AS role
           FROM organization o
           INNER JOIN member m ON m.organizationId = o.id
           WHERE m.userId = ?
           ORDER BY o.name ASC`,
        )
        .bind(session.user.id)
        .all<{ orgId: string; name: string; role: string }>();

      const items = (orgs.results ?? [])
        .map(
          (o, idx) =>
            `<label style="display:block;padding:12px;border:1px solid #dbeafe;border-radius:10px;margin:10px 0;cursor:pointer"><input type="radio" name="orgId" value="${escapeHtml(o.orgId)}" ${idx === 0 ? "checked" : ""}> <strong>${escapeHtml(o.name)}</strong> <small>(${escapeHtml(o.role)})</small></label>`,
        )
        .join("");

      return new Response(
        `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Select Company | Learn MCP</title></head><body style="font-family:Arial,sans-serif;background:#f3f7ff;color:#172554;min-height:100vh;display:grid;place-items:center;padding:20px"><main style="background:#fff;max-width:460px;width:100%;padding:32px;border-radius:16px;box-shadow:0 15px 45px #1e40af18"><h1 style="margin-top:0">Choose a company</h1><p style="color:#64748b">Pick which company this MCP connection will access.</p><form method="POST" action="/select-org"><input type="hidden" name="oauth_query" value="${escapeHtml(oauth_query)}">${items}<button type="submit" style="width:100%;padding:14px;margin-top:16px;background:#2563eb;color:#fff;border:0;border-radius:9px;font-weight:700;cursor:pointer">Continue</button></form></main></body></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
      );
    }

    if (url.pathname === "/accept-invite") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        return Response.redirect(new URL("/sign-in", request.url), 302);
      }

      const inviteId =
        request.method === "POST"
          ? String((await request.formData()).get("id") ?? "")
          : String(url.searchParams.get("id") ?? "");

      if (!inviteId) {
        return new Response("Invitation ID is required.", { status: 400 });
      }

      const invitation = await env.learn_mcp_step_20_auth
        .prepare(
          `SELECT id, organizationId, email, role, status, expiresAt
           FROM invitation
           WHERE id = ?`,
        )
        .bind(inviteId)
        .first<{
          id: string;
          organizationId: string;
          email: string;
          role: string;
          status: string;
          expiresAt: string;
        }>();

      if (
        !invitation ||
        invitation.status !== "pending" ||
        new Date(invitation.expiresAt).getTime() < Date.now()
      ) {
        return new Response("Invitation not found or expired.", { status: 404 });
      }

      if (
        !session.user.emailVerified ||
        session.user.email.toLowerCase() !== invitation.email.toLowerCase()
      ) {
        return new Response(
          "Verified email matching the invitation is required to accept.",
          { status: 403 },
        );
      }

      if (request.method === "POST") {
        const now = new Date().toISOString();
        await env.learn_mcp_step_20_auth
          .prepare(
            `INSERT INTO member (id, organizationId, userId, role, createdAt)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .bind(
            crypto.randomUUID(),
            invitation.organizationId,
            session.user.id,
            invitation.role,
            now,
          )
          .run();

        await env.learn_mcp_step_20_auth
          .prepare(`UPDATE invitation SET status = 'accepted' WHERE id = ?`)
          .bind(invitation.id)
          .run();

        return Response.redirect(new URL("/dashboard", request.url), 302);
      }

      return new Response(
        `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Accept Invitation</title></head><body><main><h1>Accept Invitation</h1><p>Join organization as <strong>${escapeHtml(invitation.role)}</strong> (${escapeHtml(invitation.email)}).</p><form method="POST" action="/accept-invite"><input type="hidden" name="id" value="${escapeHtml(invitation.id)}"><button type="submit">Accept invitation</button></form></main></body></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    }

    if (url.pathname === "/privacy" && request.method === "GET") {
      return new Response(renderLegalPage("privacy", WORKER_BASE_URL), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (url.pathname === "/terms" && request.method === "GET") {
      return new Response(renderLegalPage("terms", WORKER_BASE_URL), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (url.pathname === "/webhooks/stripe" && request.method === "POST") {
      const rawBody = await request.text();
      const sigHeader = request.headers.get("stripe-signature");
      const outcome = await handleStripeWebhookRequest(rawBody, sigHeader, getBillingDeps());
      return Response.json(outcome, { status: outcome.status });
    }

    if (url.pathname === "/billing/test-checkout") {
      const bDeps = getBillingDeps();
      const hmacKey =
        bDeps.hmacSecret || bDeps.stripeWebhookSecret || "step-20-dev-hmac-secret-32-bytes-minimum";

      if (request.method === "GET") {
        const sessionId = url.searchParams.get("session_id") ?? "";
        const plan = (url.searchParams.get("plan") === "team" ? "team" : "pro") as PlanId;
        const sig = url.searchParams.get("sig") ?? "";
        if (!sessionId.startsWith("cs_test_") || !sig) {
          return new Response("Invalid test checkout parameters.", { status: 400 });
        }
        return new Response(
          renderTestCheckoutHtml({ sessionId, planId: plan, sig }),
          { headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }

      if (request.method === "POST") {
        const form = await request.formData();
        const sessionId = String(form.get("session_id") ?? "");
        const plan = (form.get("plan") === "team" ? "team" : "pro") as PlanId;
        const sig = String(form.get("sig") ?? "");

        const nowTs = Math.floor(Date.now() / 1000);
        const webhookPayload = JSON.stringify({
          id: `evt_test_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`,
          type: "checkout.session.completed",
          created: nowTs,
          livemode: false,
          data: {
            object: {
              id: sessionId,
              customer: `cus_test_${sessionId.slice(-10)}`,
              subscription: `sub_test_${sessionId.slice(-14)}`,
              metadata: { requested_plan: plan },
            },
          },
        });

        const webhookSecret = bDeps.stripeWebhookSecret ?? "";
        if (!webhookSecret) {
          return new Response("Webhook secret is not configured.", { status: 500 });
        }

        // Verify checkout URL HMAC matches the DB-recorded session owner before firing webhook.
        const lookupMod = await import("./tenantRouter");
        const owner = await lookupMod.lookupCheckoutSessionOwner(sessionId, bDeps.hyperdriveBindings);
        if (!owner) {
          return new Response(
            renderTestCheckoutHtml({
              sessionId,
              planId: plan,
              sig,
              error: "Unknown or expired checkout session.",
            }),
            { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        }

        const expectedSig = await signTestCheckoutUrlToken(
          sessionId,
          owner.orgId,
          plan,
          hmacKey,
        );
        if (sig !== expectedSig) {
          return new Response("Invalid checkout signature.", { status: 403 });
        }

        const sigDigest = await signHmacHex(webhookSecret, `${nowTs}.${webhookPayload}`);
        const stripeSigHeader = `t=${nowTs},v1=${sigDigest}`;
        const outcome = await handleStripeWebhookRequest(webhookPayload, stripeSigHeader, bDeps);
        if (!outcome.ok) {
          return new Response(
            renderTestCheckoutHtml({
              sessionId,
              planId: plan,
              sig,
              error: outcome.error ?? "Webhook delivery failed.",
            }),
            { status: outcome.status, headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        }

        return new Response(
          renderTestCheckoutHtml({
            sessionId,
            planId: plan,
            sig,
            completed: true,
          }),
          { headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }
    }

    if (url.pathname === "/dashboard") {
      const session = await auth.api.getSession({
        headers: request.headers,
      });

      if (!session) {
        return Response.redirect(new URL("/sign-in", request.url), 302);
      }

      const userName = escapeHtml(String(session.user.name ?? "there"));

      return new Response(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dashboard | Learn MCP</title>
<style>
*{box-sizing:border-box}
body{margin:0;font-family:Arial,sans-serif;background:#f3f7ff;color:#172554;min-height:100vh;padding:32px}
main{max-width:760px;margin:50px auto;background:#fff;padding:36px;border-radius:20px;box-shadow:0 15px 45px #1e40af18}
.brand{font-size:23px;font-weight:800;color:#2563eb}
h1{margin-top:32px}
p{color:#64748b;line-height:1.6}
</style>
</head>
<body><main>
<div class="brand">Learn MCP</div>
<h1>Welcome, ${userName}!</h1>
<p>You are signed in. Your Learn MCP workspace is ready.</p>
</main></body>
</html>`, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (url.pathname === "/mcp" && request.method === "POST") {
      return protectedHandler(request);
    }

    return new Response("Not Found", { status: 404 });
  },

  async queue(batch: MessageBatch<ImportBatchMessage | Record<string, unknown>>) {
    if (batch.queue === EVENTS_QUEUE_NAME || batch.queue === EVENTS_DLQ_NAME || batch.queue.endsWith("-events") || batch.queue.endsWith("-events-dlq")) {
      await handleEventsQueueBatch(batch as unknown as EventQueueBatchLike);
      return;
    }
    await handleImportQueueBatch(batch as unknown as QueueBatchLike);
  },
};
