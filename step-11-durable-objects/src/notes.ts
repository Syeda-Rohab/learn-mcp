import * as z from "zod/v4";
import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { enforceWriteRateLimit, type UserStateDeps } from "./rateLimit";
import { tenantKey, type TenantContext } from "./tenant";

const noteSchema = z.object({
  id: z.string(),
  customerName: z.string(),
  companyName: z.string(),
  content: z.string(),
  createdAt: z.string(),
  followUpDate: z.string().nullable(),
});

interface StoredNote {
  id: string;
  customerName: string;
  companyName: string;
  content: string;
  createdAt: string;
  followUpDate: string | null;
}

function getNotesKv(kvOverride?: KVNamespace): KVNamespace {
  return kvOverride ?? (env as unknown as { NOTES: KVNamespace }).NOTES;
}

function notePrefix(ctx: Pick<TenantContext, "orgId">): string {
  return `org:${ctx.orgId}:note:`;
}

export interface NotesDeps extends UserStateDeps {
  kv?: KVNamespace;
}

export function registerNotesAndPrompts(
  server: McpServer,
  resolveCtx: () => Promise<TenantContext>,
  kvOrDeps?: KVNamespace | NotesDeps,
) {
  const deps = kvOrDeps && "userState" in kvOrDeps ? kvOrDeps : { kv: kvOrDeps as KVNamespace | undefined };
  const kvOverride = deps.kv;
  server.registerTool(
    "list_notes",
    {
      description:
        "List saved Stockroom customer notes for your company. Returns previews and pagination.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(10),
        cursor: z.string().optional(),
      }),
      outputSchema: z.object({
        notes: z.array(
          z.object({
            id: z.string(),
            customerName: z.string(),
            companyName: z.string(),
            preview: z.string(),
            createdAt: z.string(),
            followUpDate: z.string().nullable(),
          }),
        ),
        nextCursor: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
    },
    async ({ limit, cursor }) => {
      const ctx = await resolveCtx();
      const kv = getNotesKv(kvOverride);
      const prefix = notePrefix(ctx);
      const result = await kv.list({
        prefix,
        limit,
        cursor,
      });

      const notes = [];
      for (const key of result.keys) {
        const note = await kv.get<StoredNote>(key.name, "json");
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
        nextCursor: result.list_complete ? null : result.cursor ?? null,
      };

      return {
        structuredContent: data,
        content: [{
          type: "text" as const,
          text: `Found ${notes.length} customer note(s).`,
        }],
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      description:
        "Get complete details of a customer note by its ID for your company.",
      inputSchema: z.object({
        id: z.string().uuid().describe("Exact note ID."),
      }),
      outputSchema: z.object({
        note: noteSchema,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
    },
    async ({ id }) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      const kv = getNotesKv(kvOverride);
      const note = await kv.get<StoredNote>(tenantKey(ctx, "note", id), "json");

      if (!note) {
        return {
          isError: true,
          content: [{
            type: "text" as const,
            text: "Note not found.",
          }],
        };
      }

      return {
        structuredContent: { note },
        content: [{
          type: "text" as const,
          text: `Retrieved note for ${note.customerName}.`,
        }],
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      description:
        "Create and save a Stockroom customer interaction note for your company.",
      inputSchema: z.object({
        customerName: z.string().min(1).max(100),
        companyName: z.string().min(1).max(120),
        content: z.string().min(1).max(2000),
        followUpDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      }),
      outputSchema: z.object({
        note: noteSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
    },
    async ({ customerName, companyName, content, followUpDate }) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      const kv = getNotesKv(kvOverride);
      const note: StoredNote = {
        id: crypto.randomUUID(),
        customerName,
        companyName,
        content,
        createdAt: new Date().toISOString(),
        followUpDate: followUpDate ?? null,
      };

      await kv.put(tenantKey(ctx, "note", note.id), JSON.stringify(note));
      server.sendResourceListChanged();

      return {
        structuredContent: { note },
        content: [{
          type: "text" as const,
          text: `Saved customer note for ${customerName} at ${companyName}. Note ID: ${note.id}`,
        }],
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      description: "Delete one customer note using its exact ID.",
      inputSchema: z.object({
        id: z.string().uuid().describe("Exact note ID. Confirm deletion before deleting."),
      }),
      outputSchema: z.object({
        id: z.string(),
        deleted: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
      },
    },
    async ({ id }) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      const kv = getNotesKv(kvOverride);
      const key = tenantKey(ctx, "note", id);
      const existing = await kv.get(key);

      if (existing === null) {
        return {
          isError: true,
          content: [{
            type: "text" as const,
            text: "Note not found.",
          }],
        };
      }

      await kv.delete(key);
      server.sendResourceListChanged();

      return {
        structuredContent: {
          id,
          deleted: true,
        },
        content: [{
          type: "text" as const,
          text: `Successfully deleted note ${id}.`,
        }],
      };
    },
  );

  server.registerResource(
    "customer-note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const ctx = await resolveCtx();
        const kv = getNotesKv(kvOverride);
        const prefix = notePrefix(ctx);
        const result = await kv.list({ prefix });

        return {
          resources: result.keys.map((key: { name: string }) => {
            const id = key.name.slice(prefix.length);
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
      description: "Read individual saved customer notes for your company.",
      mimeType: "application/json",
    },
    async (uri, { id }) => {
      const ctx = await resolveCtx();
      const kv = getNotesKv(kvOverride);
      const noteId = Array.isArray(id) ? id[0] : id;
      const note = await kv.get(tenantKey(ctx, "note", noteId));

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

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Customer Notes",
      description:
        "Summarize saved customer notes for your company, optionally focusing on a tag or topic.",
      argsSchema: z.object({
        tag: z.string().optional(),
      }),
    },
    async ({ tag }) => {
      const ctx = await resolveCtx();
      return {
        messages: [{
          role: "user",
          content: {
            type: "text",
            text: `Summarize the saved Stockroom customer notes for company ${ctx.orgId}. ${
              tag
                ? `Focus on notes relevant to this tag or topic: ${tag}.`
                : "Include all available notes."
            } Use the list_notes tool and relevant note:// resources to retrieve note details. Identify important customer interactions, follow-up dates, and pending actions.`,
          },
        }],
      };
    },
  );
}
