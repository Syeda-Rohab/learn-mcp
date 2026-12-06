import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

const NOTE_PREFIX = "note:";

const noteSchema = {
  id: z.string(),
  customerName: z.string(),
  companyName: z.string(),
  content: z.string(),
  createdAt: z.string(),
  followUpDate: z.string().nullable(),
};

function createServer() {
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
        id: z.string().uuid(),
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
        id: z.string().uuid(),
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

  return server;
}

const handler = createMcpHandler(createServer, {
  route: "/mcp",
});

export default {
  fetch(
    request: Parameters<typeof handler>[0],
    env: Parameters<typeof handler>[1],
    ctx: Parameters<typeof handler>[2],
  ) {
    return handler(request, env, ctx);
  },
};

