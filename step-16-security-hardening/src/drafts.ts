import * as z from "zod/v4";
import { McpServer } from "@modelcontextprotocol/server";
import type { EventsDeps } from "./events";
import {
  createDestructiveStateCodec,
  emitAuditLog,
  enforceDestructiveConfirmation,
  type AuditSink,
  type DestructiveCodecBundle,
} from "./security";
import { enforceWriteRateLimit, getUserStateStub } from "./rateLimit";
import { createTenantOrder, parsePositiveId } from "./sales";
import type { TenantContext } from "./tenant";
import { withTenantDb } from "./tenantRouter";

export interface DraftToolsDeps extends EventsDeps {
  confirmationCodec?: DestructiveCodecBundle;
  auditSink?: AuditSink;
}

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{
      type: "text" as const,
      text: message,
    }],
  };
}

export function registerDraftTools(
  server: McpServer,
  resolveCtx: () => Promise<TenantContext>,
  deps?: DraftToolsDeps,
) {
  server.registerTool(
    "add_to_draft",
    {
      description:
        "Add a product line or set the customer on your strongly consistent UserState draft order (expires after 24 hours of inactivity). " +
        "Build a draft over multiple messages before submitting it with submit_draft.",
      inputSchema: z.object({
        customer_id: z
          .union([z.number().int().positive(), z.string().trim().min(1)])
          .optional()
          .describe("Optional customer ID for the draft order (required before or at submit_draft)."),
        product_id: z
          .union([z.number().int().positive(), z.string().trim().min(1)])
          .describe("Positive integer product ID in the signed-in company's catalog."),
        quantity: z.number().int().min(1).max(10000).default(1),
        replace_quantity: z
          .boolean()
          .default(false)
          .describe("If true, set the product's quantity instead of adding to an existing draft line."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ customer_id, product_id, quantity, replace_quantity }) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      const parsedProductId = parsePositiveId(product_id);
      if (!parsedProductId) {
        return toolError("Invalid product_id: provide a positive integer product ID.");
      }

      let parsedCustomerId: string | undefined;
      if (customer_id !== undefined) {
        const candidate = parsePositiveId(customer_id);
        if (!candidate) {
          return toolError("Invalid customer_id: provide a positive integer customer ID.");
        }
        parsedCustomerId = candidate;
      }

      const verified = await withTenantDb(
        ctx,
        async (db) => {
          let customerName: string | null | undefined;
          if (parsedCustomerId) {
            const customer = await db.query<{ customer_id: string; customer_name: string }>(
              "SELECT customer_id::text, customer_name FROM customers WHERE org_id = $1 AND customer_id = $2",
              [ctx.orgId, parsedCustomerId],
            );
            if (customer.rowCount === 0) {
              return { error: "Customer not found for this company." };
            }
            customerName = customer.rows[0].customer_name;
          }

          const product = await db.query<{
            product_id: string;
            product_name: string;
            current_price: string;
          }>(
            "SELECT product_id::text, product_name, current_price::text FROM products WHERE org_id = $1 AND product_id = $2",
            [ctx.orgId, parsedProductId],
          );
          if (product.rowCount === 0) {
            return { error: "Product not found for this company." };
          }

          return {
            customerName,
            productName: product.rows[0].product_name,
            unitPrice: String(product.rows[0].current_price),
          };
        },
        deps?.hyperdriveBindings,
      );

      if ("error" in verified && typeof verified.error === "string") {
        return toolError(verified.error);
      }

      const stub = getUserStateStub(ctx, deps);
      const draft = await stub.addToDraft({
        customerId: parsedCustomerId,
        customerName: verified.customerName,
        productId: parsedProductId,
        productName: verified.productName,
        unitPrice: verified.unitPrice,
        quantity,
        replaceQuantity: replace_quantity,
      });

      const payload = {
        orgId: ctx.orgId,
        draft,
      };
      return {
        structuredContent: payload,
        content: [{
          type: "text" as const,
          text: JSON.stringify(payload, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "view_draft",
    {
      description:
        "View the signed-in user's current draft order and its 24-hour inactivity expiration time.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const ctx = await resolveCtx();
      const stub = getUserStateStub(ctx, deps);
      const draft = await stub.getDraft();

      const payload = {
        orgId: ctx.orgId,
        hasDraft: draft !== null && draft.items.length > 0,
        draft,
      };
      return {
        structuredContent: payload,
        content: [{
          type: "text" as const,
          text: JSON.stringify(payload, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "clear_draft",
    {
      description:
        "Discard the signed-in user's active draft order and cancel its cleanup alarm. Requires explicit user confirmation (`CLEAR DRAFT`).",
      inputSchema: z.object({
        confirm_token: z.string().trim().min(1).max(2000).optional(),
        confirm_phrase: z.string().trim().min(1).max(200).optional(),
        use_elicitation: z.boolean().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async ({ confirm_token, confirm_phrase, use_elicitation }, extra) => {
      const started = Date.now();
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      const codec = deps?.confirmationCodec ?? createDestructiveStateCodec();
      const gate = await enforceDestructiveConfirmation({
        ctx,
        codec,
        toolName: "clear_draft",
        args: { action: "clear_draft" },
        expectedPhrase: "CLEAR DRAFT",
        summaryMessage: "Discard your current draft order and cancel its scheduled cleanup alarm.",
        confirmToken: confirm_token,
        confirmPhrase: confirm_phrase,
        useElicitation: use_elicitation,
        mcpReq: (extra as { mcpReq?: { requestState?: <T>() => T | undefined; inputResponses?: Record<string, unknown> } } | undefined)?.mcpReq,
      });

      if (!gate.confirmed) {
        emitAuditLog(
          { orgId: ctx.orgId, actorId: ctx.userId, actorType: "user", role: ctx.role, tool: "clear_draft", outcome: "confirmation_required", durationMs: Date.now() - started, requestId: crypto.randomUUID() },
          deps?.auditSink,
        );
        return gate.response as ReturnType<typeof toolError>;
      }

      const stub = getUserStateStub(ctx, deps);
      const cleared = await stub.clearDraft();

      emitAuditLog(
        { orgId: ctx.orgId, actorId: ctx.userId, actorType: "user", role: ctx.role, tool: "clear_draft", outcome: "allowed", durationMs: Date.now() - started, requestId: crypto.randomUUID() },
        deps?.auditSink,
      );

      const payload = {
        orgId: ctx.orgId,
        cleared,
      };
      return {
        structuredContent: payload,
        content: [{
          type: "text" as const,
          text: JSON.stringify(payload, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "submit_draft",
    {
      description:
        "Validate the signed-in user's draft order, save the order and line items to Neon idempotently under row-level security, " +
        "and clear the draft only after the Neon order is committed. Retrying after a partial failure never creates a duplicate order.",
      inputSchema: z.object({
        customer_id: z
          .union([z.number().int().positive(), z.string().trim().min(1)])
          .optional()
          .describe("Optional customer ID if not already set on the draft."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ customer_id }) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      const stub = getUserStateStub(ctx, deps);
      const draft = await stub.getDraft();
      if (!draft || draft.items.length === 0) {
        return toolError("Draft order is empty. Add items with add_to_draft before submitting.");
      }

      let resolvedCustomerId = draft.customerId;
      if (customer_id !== undefined) {
        const parsed = parsePositiveId(customer_id);
        if (!parsed) {
          return toolError("Invalid customer_id: provide a positive integer customer ID.");
        }
        resolvedCustomerId = parsed;
      }

      if (!resolvedCustomerId) {
        return toolError(
          "Draft order has no customer_id yet. Pass customer_id to add_to_draft or submit_draft.",
        );
      }

      const outcome = await createTenantOrder(
        ctx,
        {
          customerId: resolvedCustomerId,
          items: draft.items.map((item) => ({
            productId: item.productId,
            quantity: item.quantity,
          })),
          draftId: draft.draftId,
        },
        deps,
      );

      if (!("order" in outcome)) {
        return toolError(outcome.error);
      }

      // Clear the draft only AFTER Neon commits so retries remain safe and idempotent.
      await stub.clearDraft(draft.draftId);

      const payload = {
        submitted: true,
        idempotentReplay: outcome.alreadySubmitted,
        draftCleared: true,
        order: outcome.order,
      };
      return {
        structuredContent: payload,
        content: [{
          type: "text" as const,
          text: JSON.stringify(payload, null, 2),
        }],
      };
    },
  );
}
