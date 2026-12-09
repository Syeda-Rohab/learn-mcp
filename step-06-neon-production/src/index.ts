import { registerSalesTools } from './sales';
import * as z from "zod/v4";
import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { auth } from "./auth";
import { requireMcpAuth } from "@better-auth/mcp";
import { getMigrations } from "better-auth/db/migration";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";


const NOTE_PREFIX = "note:";

const noteSchema = {
  id: z.string(),
  customerName: z.string(),
  companyName: z.string(),
  content: z.string(),
  createdAt: z.string(),
  followUpDate: z.string().nullable(),
};


function createServer({ authInfo }: { authInfo?: { extra?: Record<string, unknown> } } = {}) {
  const server = new McpServer({
    name: "stockroom-notes",
    version: "1.0.0",
  });

  // TOOL 1: List customer notes
  server.registerTool(
    "list_notes",
    {
      description:
        "List saved Stockroom customer notes. Returns previews and pagination.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).default(10),
        cursor: z.string().optional(),
      },
      outputSchema: {
        notes: z.array(z.object({
          id: z.string(),
          customerName: z.string(),
          companyName: z.string(),
          preview: z.string(),
          createdAt: z.string(),
          followUpDate: z.string().nullable(),
        })),
        nextCursor: z.string().nullable(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
    },
    async ({ limit, cursor }) => {
      const result = await env.NOTES.list({
        prefix: NOTE_PREFIX,
        limit,
        cursor,
      });

      const notes = [];

      for (const key of result.keys) {
        const note = await env.NOTES.get(
          key.name,
          "json",
        ) as {
          id: string;
          customerName: string;
          companyName: string;
          content: string;
          createdAt: string;
          followUpDate: string | null;
        } | null;

        if (note) {
          notes.push({
            id: note.id,
            customerName: note.customerName,
            companyName: note.companyName,
            preview: note.content.slice(0, 120),
            createdAt: note.createdAt,
            followUpDate: note.followUpDate,
          });
        }
      }

      const data = {
        notes,
        nextCursor: result.list_complete
          ? null
          : result.cursor ?? null,
      };

      return {
        structuredContent: data,
        content: [{
          type: "text",
          text: `Found ${notes.length} customer note(s).`,
        }],
      };
    },
  );

  // TOOL 2: Get one note
  server.registerTool(
    "get_note",
    {
      description:
        "Get complete details of a customer note by its ID.",
      inputSchema: {
        id: z.string().uuid().describe("Exact note ID. Confirm deletion before deleting."),
      },
      outputSchema: {
        note: z.object(noteSchema),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
    },
    async ({ id }) => {
      const note = await env.NOTES.get(
        `${NOTE_PREFIX}${id}`,
        "json",
      );

      if (!note) {
        return {
          isError: true,
          content: [{
            type: "text",
            text: `Note ${id} was not found.`,
          }],
        };
      }

      return {
        structuredContent: { note },
        content: [{
          type: "text",
          text: `Retrieved note for ${(note as { customerName: string }).customerName}.`,
        }],
      };
    },
  );

  // TOOL 3: Create a customer note
  server.registerTool(
    "create_note",
    {
      description:
        "Create and save a Stockroom customer interaction note.",
      inputSchema: {
        customerName: z.string().min(1).max(100),
        companyName: z.string().min(1).max(120),
        content: z.string().min(1).max(2000),
        followUpDate: z.string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
      },
      outputSchema: {
        note: z.object(noteSchema),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
    },
    async ({
      customerName,
      companyName,
      content,
      followUpDate,
    }) => {
      const note = {
        id: crypto.randomUUID(),
        customerName,
        companyName,
        content,
        createdAt: new Date().toISOString(),
        followUpDate: followUpDate ?? null,
      };

      await env.NOTES.put(
        `${NOTE_PREFIX}${note.id}`,
        JSON.stringify(note),
      );

      server.sendResourceListChanged();

      return {
        structuredContent: { note },
        content: [{
          type: "text",
          text: `Saved customer note for ${customerName} at ${companyName}. Note ID: ${note.id}`,
        }],
      };
    },
  );

  // TOOL 4: Delete a note
  server.registerTool(
    "delete_note",
    {
      description:
        "Delete one customer note using its exact ID.",
      inputSchema: {
        id: z.string().uuid().describe("Exact note ID. Confirm deletion before deleting."),
      },
      outputSchema: {
        id: z.string(),
        deleted: z.boolean(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
      },
    },
    async ({ id }) => {
      const key = `${NOTE_PREFIX}${id}`;
      const existing = await env.NOTES.get(key);

      if (existing === null) {
        return {
          isError: true,
          content: [{
            type: "text",
            text: `Note ${id} was not found.`,
          }],
        };
      }

      await env.NOTES.delete(key);

      server.sendResourceListChanged();

      return {
        structuredContent: {
          id,
          deleted: true,
        },
        content: [{
          type: "text",
          text: `Successfully deleted note ${id}.`,
        }],
      };
    },
  );

  // RESOURCE: Each note is available at note://{id}
  server.registerResource(
    "customer-note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const result = await env.NOTES.list({
          prefix: NOTE_PREFIX,
        });

        return {
          resources: result.keys.map((key: { name: string }) => {
            const id = key.name.slice(NOTE_PREFIX.length);

            return {
              uri: `note://${id}`,
              name: `Customer note ${id}`,
              mimeType: "application/json",
            };
          }),
        };
      },
    }),
    {
      title: "Stockroom Customer Notes",
      description: "Read individual saved customer notes.",
      mimeType: "application/json",
    },
    async (uri, { id }) => {
      const note = await env.NOTES.get(
        `${NOTE_PREFIX}${id}`,
      );

      if (!note) {
        return {
          contents: [{
            uri: uri.href,
            mimeType: "text/plain",
            text: "Note not found.",
          }],
        };
      }

      return {
        contents: [{
          uri: uri.href,
          mimeType: "application/json",
          text: note,
        }],
      };
    },
  );

  // PROMPT: Summarize customer notes
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Customer Notes",
      description:
        "Summarize saved customer notes, optionally focusing on a tag or topic.",
      argsSchema: {
        tag: z.string().optional(),
      },
    },
    ({ tag }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text:
            `Summarize the saved Stockroom customer notes. ${
              tag
                ? `Focus on notes relevant to this tag or topic: ${tag}.`
                : "Include all available notes."
            } Use the list_notes tool and relevant note:// resources to retrieve note details. Identify important customer interactions, follow-up dates, and pending actions.`,
        },
      }],
    }),
  );

  registerSalesTools(server, async () => {
  const userId = String(authInfo?.extra?.userId ?? "");
  if (!userId) throw new Error("Authenticated user ID missing");

  const result = await env.learn_mcp_step_06_auth
    .prepare(
      `SELECT o.id AS organizationId
       FROM organization o
       INNER JOIN member m ON m.organizationId = o.id
       WHERE m.userId = ? AND o.slug = ?`
    )
    .bind(userId, `user-${userId}`)
    .first<{ organizationId: string }>();

  if (!result) throw new Error("Company membership not found");
  return result.organizationId;
});
  return server;
}


const handler = createMcpHandler(createServer, {
  legacy: "stateless",
});

const protectedHandler = requireMcpAuth(
  auth,
  (request, claims) =>
    handler.fetch(request, {
      authInfo: {
        token: request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "",
        clientId: String(claims.client_id ?? ""),
        scopes: String(claims.scope ?? "").split(" ").filter(Boolean),
        extra: { userId: claims.sub },
      },
    }),
  {
    resource:
      "https://learn-mcp-step-06.syeda-rohab.workers.dev/mcp",
  },
);

export default {
  async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname === "/migrate" && request.method === "POST") {
  const secret = request.headers.get("x-migration-secret");
  const expected = env.BETTER_AUTH_SECRET;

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
</html>`,{headers:{"Content-Type":"text/html; charset=utf-8"}});
}

if (url.pathname === "/consent" && request.method === "POST") {
  try {
    const form = await request.formData();
    const oauth_query = String(form.get("oauth_query") ?? "");
    const accept = form.get("accept") === "true";
    if (!oauth_query) {
      return new Response("Missing OAuth request. Please restart the connection.", { status: 400 });
    }
    const result = await auth.api.oauth2Consent({
      body: { accept, oauth_query },
      headers: request.headers,
    });
    if (result.url) return Response.redirect(result.url, 302);
    return new Response("The consent request could not be completed.", { status: 400 });
  } catch {
    return new Response("The consent request is invalid or has expired. Please restart the connection.", { status: 400 });
  }
}

if (url.pathname === "/consent" && request.method === "GET") {
  const params = new URL(request.url).searchParams;
  const signedKeys = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
  const oauth_query = new URLSearchParams([...params].filter(([key]) => signedKeys.has(key))).toString();
  if (!oauth_query) {
    return new Response("Missing OAuth request. Please restart the connection.", { status: 400 });
  }

  const { secret } = await auth.$context;
  const valid = await verifyOAuthQueryParams(oauth_query, secret);
  if (!valid) {
    return new Response("This consent request is invalid or has expired. Please restart the connection.", { status: 400 });
  }

  try {
    const clientId = params.get("client_id");
    if (!clientId) return new Response("The OAuth request is missing its client ID.", { status: 400 });

    const client = await auth.api.getOAuthClientPublic({
      query: { client_id: clientId },
      headers: request.headers,
    });

    const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[char]!);

    const clientName = escapeHtml(String(client.client_name ?? "An application"));
    const scopes = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);
    const scopeItems = scopes.length
      ? scopes.map((scope) => `<li>${escapeHtml(scope)}</li>`).join("")
      : "<li>Basic account access</li>";

    const redirectUri = params.get("redirect_uri") ?? "";
    let redirectDestination = redirectUri;
    try { redirectDestination = new URL(redirectUri).host || redirectUri; } catch {}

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
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
  } catch {
    return new Response("Unable to load the requesting application. Please sign in and restart the connection.", { status: 400 });
  }
}

    if (url.pathname === "/dashboard") {
      const session = await auth.api.getSession({
        headers: request.headers,
      });

      if (!session) {
        return Response.redirect(new URL("/sign-in", request.url), 302);
      }

      const userName = String(session.user.name ?? "there")
        .replace(/[&<>"']/g, (char) => ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[char]!);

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
};










