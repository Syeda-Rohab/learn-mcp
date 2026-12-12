import { McpServer, readRequestBody } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { getMigrations } from "better-auth/db/migration";
import { requireMcpAuth } from "@better-auth/mcp";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { auth } from "./auth";
import { registerCompanyTools } from "./company";
import { registerInventoryTools } from "./inventory";
import { emitToolTelemetry, withSpan } from "./observability";
import {
  checkToolScopeChallenge,
  createDestructiveStateCodec,
  emitAuditLog,
  insufficientScopeHttpResponse,
  MAX_MCP_BODY_BYTES,
  verifyTokenClaimsForServer,
} from "./security";
import { resolveTenantContext, type TenantContext } from "./tenant";
import { resolveTenantTier } from "./tenantRouter";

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
  "https://learn-mcp-step-21.syedarohaba.workers.dev"
).replace(/\/$/, "");

function createServer({
  authInfo,
}: { authInfo?: { extra?: Record<string, unknown> } } = {}) {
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
        authDb: env.learn_mcp_step_21_auth,
        resolveTier: (orgId) =>
          resolveTenantTier(orgId, {
            kv: env.NOTES,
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
      name: "stockroom-inventory",
      version: "1.0.0",
    },
    {
      requestState: {
        verify: codec.verifyFromServerContext,
      },
      maxToolInputElements: 2000,
    },
  );

  registerInventoryTools(server, resolveCtx, { confirmationCodec: codec });
  registerCompanyTools(server, resolveCtx, { confirmationCodec: codec });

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

    try {
      const parsed = JSON.parse(bodyCheck.text) as
        | { method?: unknown; params?: { name?: unknown } }
        | Array<{ method?: unknown; params?: { name?: unknown } }>;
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
        }
      }
    } catch {
      // Malformed JSON handled by MCP handler.
    }

    return withSpan(
      {
        span: "mcp.http.request",
        traceId,
        orgId: tokenCheck.orgId ?? "unassigned",
        actorId: tokenCheck.userId,
        attributes: { tools: calledTools.join(",") || "protocol" },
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
  { resource: RESOURCE_URL },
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
        const { toBeCreated, toBeAdded, runMigrations } = await getMigrations(auth.options);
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
<title>Sign in | Stockroom Inventory</title>
<style>
*{box-sizing:border-box}
body{margin:0;font-family:Arial,sans-serif;background:#f3f7ff;color:#172554;min-height:100vh;display:grid;place-items:center;padding:20px}
.card{background:white;width:100%;max-width:430px;padding:38px;border-radius:20px;box-shadow:0 15px 45px #1e40af18}
.logo{font-size:24px;font-weight:800;color:#2563eb}
p{color:#64748b;line-height:1.5}
h1{margin:24px 0 8px;font-size:26px}
label{display:block;margin:16px 0 6px;font-size:14px;font-weight:600}
input{width:100%;padding:13px;border:1px solid #cbd5e1;border-radius:9px;font-size:15px}
button{width:100%;padding:14px;margin-top:20px;background:#2563eb;color:white;border:0;border-radius:9px;font-size:16px;font-weight:bold;cursor:pointer}
button:hover{background:#1d4ed8}
.switch{text-align:center;margin-top:18px;font-size:14px}
a{color:#2563eb;cursor:pointer}
#name{display:none}
#message{font-size:14px;color:#dc2626}
</style>
</head>
<body>
<div class="card">
<div class="logo">Stockroom Inventory</div>
<h1 id="heading">Welcome back</h1>
<p id="sub">Sign in to access your warehouse workspace.</p>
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
<div class="switch"><span id="switchText">New to Stockroom Inventory?</span> <a id="toggle">Create account</a></div>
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
 sub.textContent=signup?"Create a workspace for your stockroom team.":"Sign in to access your warehouse workspace.";
 submit.textContent=signup?"Create account":"Sign in";
 toggle.textContent=signup?"Sign in":"Create account";
 document.getElementById("switchText").textContent=signup?"Already have an account?":"New to Stockroom Inventory?";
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
          return new Response("Missing OAuth request.", { status: 400 });
        }
        const result = await auth.api.oauth2Consent({
          body: { accept, oauth_query },
          headers: request.headers,
        });
        if (result.url) return Response.redirect(result.url, 302);
        return new Response("Consent request failed.", { status: 400 });
      } catch {
        return new Response("Invalid or expired consent request.", { status: 400 });
      }
    }

    if (url.pathname === "/consent" && request.method === "GET") {
      const params = url.searchParams;
      const signedKeys = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
      const oauth_query = new URLSearchParams(
        [...params].filter(([key]) => signedKeys.has(key)),
      ).toString();
      if (!oauth_query) return new Response("Missing OAuth request.", { status: 400 });

      const { secret } = await auth.$context;
      const valid = await verifyOAuthQueryParams(oauth_query, secret);
      if (!valid) return new Response("Invalid or expired consent request.", { status: 400 });

      try {
        const clientId = params.get("client_id");
        if (!clientId) return new Response("Missing client ID.", { status: 400 });
        const client = await auth.api.getOAuthClientPublic({
          query: { client_id: clientId },
          headers: request.headers,
        });
        const clientName = escapeHtml(String(client.client_name ?? "MCP Client"));
        const scopes = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);
        const scopeItems = scopes.length
          ? scopes.map((s) => `<li>${escapeHtml(s)}</li>`).join("")
          : "<li>Basic account access</li>";
        const redirectUri = params.get("redirect_uri") ?? "";
        let redirectHost = redirectUri;
        try {
          redirectHost = new URL(redirectUri).host || redirectUri;
        } catch {}

        return new Response(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Authorize | Stockroom Inventory</title>
<style>*{box-sizing:border-box}body{margin:0;font-family:Arial,sans-serif;background:#f3f7ff;color:#172554;min-height:100vh;display:grid;place-items:center;padding:20px}.card{background:#fff;width:100%;max-width:520px;padding:38px;border-radius:20px;box-shadow:0 15px 45px #1e40af18}.logo{font-size:24px;font-weight:800;color:#2563eb}.details{background:#f8faff;border:1px solid #dbeafe;border-radius:12px;padding:16px;margin:20px 0}button{width:100%;padding:14px;margin-top:12px;border-radius:9px;font-size:15px;font-weight:700;cursor:pointer}.allow{background:#2563eb;color:#fff;border:0}.deny{background:#fff;color:#2563eb;border:1px solid #bfdbfe}</style></head>
<body><main class="card"><div class="logo">Stockroom Inventory</div><h1>Authorize access</h1><p><strong>${clientName}</strong> is requesting access to your Stockroom Inventory workspace.</p><section class="details"><p><strong>Permissions</strong></p><ul>${scopeItems}</ul><p><strong>Return host:</strong> ${escapeHtml(redirectHost)}</p></section><form method="POST" action="/consent"><input type="hidden" name="oauth_query" value="${escapeHtml(oauth_query)}"><button class="allow" type="submit" name="accept" value="true">Allow access</button><button class="deny" type="submit" name="accept" value="false">Deny</button></form></main></body></html>`, {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
        });
      } catch {
        return new Response("Unable to load requesting application.", { status: 400 });
      }
    }

    if (url.pathname === "/select-org" && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return new Response("Authentication required.", { status: 401 });
      const form = await request.formData();
      const orgId = String(form.get("orgId") ?? "").trim();
      const oauth_query = String(form.get("oauth_query") ?? "");

      const membership = await env.learn_mcp_step_21_auth
        .prepare(`SELECT id FROM member WHERE userId = ? AND organizationId = ?`)
        .bind(session.user.id, orgId)
        .first<{ id: string }>();
      if (!membership) return new Response("Forbidden: not a company member.", { status: 403 });

      await env.learn_mcp_step_21_auth
        .prepare(`UPDATE session SET activeOrganizationId = ? WHERE id = ?`)
        .bind(orgId, session.session.id)
        .run();

      const continueReq = new Request(new URL("/api/auth/oauth2/continue", request.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          cookie: request.headers.get("cookie") ?? "",
          origin: url.origin,
        },
        body: JSON.stringify({ postLogin: true, oauth_query: oauth_query || undefined }),
      });
      const continueRes = await auth.handler(continueReq);
      const continueData = (await continueRes.json().catch(() => ({}))) as { url?: string; message?: string };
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
      return new Response(continueData.message || "Could not continue OAuth sign-in.", { status: 400 });
    }

    if (url.pathname === "/select-org" && request.method === "GET") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.redirect(new URL("/sign-in", request.url), 302);
      const params = url.searchParams;
      const signedKeys = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
      const oauth_query = new URLSearchParams([...params].filter(([key]) => signedKeys.has(key))).toString();

      const orgs = await env.learn_mcp_step_21_auth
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
        `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Select Company | Stockroom Inventory</title></head><body style="font-family:Arial,sans-serif;background:#f3f7ff;color:#172554;min-height:100vh;display:grid;place-items:center;padding:20px"><main style="background:#fff;max-width:460px;width:100%;padding:32px;border-radius:16px"><h1 style="margin-top:0">Choose a company</h1><form method="POST" action="/select-org"><input type="hidden" name="oauth_query" value="${escapeHtml(oauth_query)}">${items}<button type="submit" style="width:100%;padding:14px;margin-top:16px;background:#2563eb;color:#fff;border:0;border-radius:9px;font-weight:700;cursor:pointer">Continue</button></form></main></body></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
      );
    }

    if (url.pathname === "/accept-invite") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.redirect(new URL("/sign-in", request.url), 302);
      const inviteId =
        request.method === "POST"
          ? String((await request.formData()).get("id") ?? "")
          : String(url.searchParams.get("id") ?? "");
      if (!inviteId) return new Response("Invitation ID is required.", { status: 400 });

      const invitation = await env.learn_mcp_step_21_auth
        .prepare(`SELECT id, organizationId, email, role, status, expiresAt FROM invitation WHERE id = ?`)
        .bind(inviteId)
        .first<{ id: string; organizationId: string; email: string; role: string; status: string; expiresAt: string }>();

      if (!invitation || invitation.status !== "pending" || new Date(invitation.expiresAt).getTime() < Date.now()) {
        return new Response("Invitation not found or expired.", { status: 404 });
      }
      if (!session.user.emailVerified || session.user.email.toLowerCase() !== invitation.email.toLowerCase()) {
        return new Response("Verified email matching invitation required.", { status: 403 });
      }

      if (request.method === "POST") {
        await env.learn_mcp_step_21_auth
          .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
          .bind(crypto.randomUUID(), invitation.organizationId, session.user.id, invitation.role, new Date().toISOString())
          .run();
        await env.learn_mcp_step_21_auth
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

    if (url.pathname === "/dashboard") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.redirect(new URL("/sign-in", request.url), 302);
      const userName = escapeHtml(String(session.user.name ?? "there"));
      return new Response(
        `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Dashboard | Stockroom Inventory</title></head><body style="margin:0;font-family:Arial,sans-serif;background:#f3f7ff;color:#172554;min-height:100vh;padding:32px"><main style="max-width:760px;margin:50px auto;background:#fff;padding:36px;border-radius:20px"><div style="font-size:23px;font-weight:800;color:#2563eb">Stockroom Inventory</div><h1>Welcome, ${userName}!</h1><p style="color:#64748b">Your Stockroom Inventory workspace is ready.</p></main></body></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    }

    if (url.pathname === "/mcp" && request.method === "POST") {
      return protectedHandler(request);
    }

    return new Response("Not Found", { status: 404 });
  },
};
