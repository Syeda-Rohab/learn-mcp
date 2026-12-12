import * as z from "zod/v4";
import { McpServer } from "@modelcontextprotocol/server";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { env } from "cloudflare:workers";
import { loadCompanySettings, type CompanyDeps } from "./company";
import {
  INVENTORY_KPIS_HTML,
  PO_CARD_HTML,
  REORDER_FORM_HTML,
  STOCK_TABLE_HTML,
} from "./generated/widgets";
import { enforceWriteRateLimit, getUserStateStub, type UserStateDeps } from "./rateLimit";
import {
  createDestructiveStateCodec,
  emitAuditLog,
  enforceDestructiveConfirmation,
  redactSecrets,
  sanitizeUntrustedText,
  UNTRUSTED_DATA_NOTICE,
  type AuditSink,
  type DestructiveCodecBundle,
} from "./security";
import { assertAdmin, TenantAccessError, tenantKey, type TenantContext } from "./tenant";
import { queryTenant, withTenantDb, type HyperdriveBindings } from "./tenantRouter";

export const STOCK_TABLE_URI = "ui://stockroom/stock-table.html";
export const REORDER_FORM_URI = "ui://stockroom/reorder-form.html";
export const PO_CARD_URI = "ui://stockroom/po-card.html";
export const INVENTORY_KPIS_URI = "ui://stockroom/inventory-kpis.html";

export interface InventoryDeps extends UserStateDeps {
  kv?: KVNamespace;
  hyperdriveBindings?: HyperdriveBindings;
  confirmationCodec?: DestructiveCodecBundle;
  auditSink?: AuditSink;
}

interface SupplierRow {
  supplier_id: string | number;
  supplier_name: string;
  contact_email: string;
  lead_time_days: number;
  payment_terms: string;
  notes: string;
}

interface StockRow {
  product_id: string | number;
  sku: string;
  product_name: string;
  category: string;
  primary_supplier_id: string | number;
  supplier_name: string;
  warehouse_location: string;
  unit_cost: string | number;
  on_hand_qty: number;
  reorder_point: number;
  reorder_qty: number;
}

interface PoHeaderRow {
  po_id: string;
  supplier_id: string | number;
  supplier_name: string;
  lead_time_days: number;
  status: string;
  created_by_user_id: string;
  approved_by_user_id: string | null;
  expected_delivery_date: string | null;
  notes: string;
  created_at: unknown;
  updated_at: unknown;
}

interface PoItemRow {
  po_item_id: string | number;
  product_id: string | number;
  sku: string;
  product_name: string;
  quantity: number;
  unit_cost: string | number;
}

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

function getKv(deps?: InventoryDeps): KVNamespace {
  return deps?.kv ?? (env as unknown as { NOTES: KVNamespace }).NOTES;
}

function formatIso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return String(v ?? "");
}

function registerWidgetResource(
  server: McpServer,
  title: string,
  uri: string,
  html: string,
) {
  registerAppResource(
    server,
    title,
    uri,
    {
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: true,
          csp: { connectDomains: [], resourceDomains: [] },
        },
      },
    },
    async () => ({
      contents: [
        {
          uri,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              prefersBorder: true,
              csp: { connectDomains: [], resourceDomains: [] },
            },
          },
        },
      ],
    }),
  );
}

/**
 * Loads suppliers via Workers KV cache (`org:<orgId>:suppliers`, 60s TTL) with Neon fallback.
 */
async function loadSuppliersCached(ctx: TenantContext, deps?: InventoryDeps) {
  const kv = getKv(deps);
  const key = tenantKey(ctx, "suppliers");
  const cached = await kv.get<Array<Record<string, unknown>>>(key, "json");
  if (Array.isArray(cached)) {
    return { source: "kv-cache" as const, suppliers: cached };
  }

  const rows = await queryTenant<SupplierRow>(
    ctx,
    `SELECT supplier_id, supplier_name, contact_email, lead_time_days, payment_terms, notes
     FROM public.suppliers
     WHERE org_id = $1
     ORDER BY supplier_name ASC`,
    [ctx.orgId],
    deps?.hyperdriveBindings,
  );

  const mapped = rows.map((r) => ({
    supplierId: Number(r.supplier_id),
    supplierName: r.supplier_name,
    contactEmail: r.contact_email,
    leadTimeDays: Number(r.lead_time_days),
    paymentTerms: r.payment_terms,
    notes: sanitizeUntrustedText(r.notes, 300),
  }));

  await kv.put(key, JSON.stringify(mapped), { expirationTtl: 60 });
  return { source: "database" as const, suppliers: mapped };
}

async function fetchPurchaseOrderDetails(
  ctx: TenantContext,
  poId: string,
  deps?: InventoryDeps,
) {
  return withTenantDb(
    ctx,
    async (db) => {
      const headerRes = await db.query<PoHeaderRow>(
        `SELECT po.po_id, po.supplier_id, s.supplier_name, s.lead_time_days,
                po.status, po.created_by_user_id, po.approved_by_user_id,
                po.expected_delivery_date::text, po.notes, po.created_at, po.updated_at
         FROM public.purchase_orders po
         INNER JOIN public.suppliers s
           ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
         WHERE po.org_id = $1 AND po.po_id = $2
         LIMIT 1`,
        [ctx.orgId, poId],
      );
      if (headerRes.rowCount === 0) {
        return null;
      }
      const itemsRes = await db.query<PoItemRow>(
        `SELECT i.po_item_id, i.product_id, p.sku, p.product_name, i.quantity, i.unit_cost
         FROM public.purchase_order_items i
         INNER JOIN public.products p
           ON p.org_id = i.org_id AND p.product_id = i.product_id
         WHERE i.org_id = $1 AND i.po_id = $2
         ORDER BY i.po_item_id ASC`,
        [ctx.orgId, poId],
      );
      const h = headerRes.rows[0];
      const items = itemsRes.rows.map((item) => ({
        productId: Number(item.product_id),
        sku: item.sku,
        productName: item.product_name,
        quantity: Number(item.quantity),
        unitCost: Number(item.unit_cost),
        lineTotal: Number((Number(item.quantity) * Number(item.unit_cost)).toFixed(2)),
      }));
      const totalCost = Number(
        items.reduce((sum, line) => sum + line.lineTotal, 0).toFixed(2),
      );
      return {
        orgId: ctx.orgId,
        poId: h.po_id,
        supplierId: Number(h.supplier_id),
        supplierName: h.supplier_name,
        leadTimeDays: Number(h.lead_time_days),
        status: h.status,
        createdByUserId: h.created_by_user_id,
        approvedByUserId: h.approved_by_user_id,
        expectedDeliveryDate: h.expected_delivery_date,
        notes: sanitizeUntrustedText(h.notes, 300),
        totalCost,
        items,
        createdAt: formatIso(h.created_at),
        updatedAt: formatIso(h.updated_at),
        untrustedFields: ["notes"],
        securityNotice: UNTRUSTED_DATA_NOTICE,
      };
    },
    deps?.hyperdriveBindings,
  );
}

async function executeCreatePurchaseOrder(
  ctx: TenantContext,
  input: {
    supplierId: number;
    items: Array<{ productId: number; quantity: number }>;
    notes?: string;
    expectedDeliveryDate?: string;
  },
  deps?: InventoryDeps,
) {
  const companyDeps: CompanyDeps = {
    kv: getKv(deps),
    hyperdriveBindings: deps?.hyperdriveBindings,
  };
  const { settings } = await loadCompanySettings(ctx, companyDeps);

  return withTenantDb(
    ctx,
    async (db) => {
      const supRes = await db.query<{ supplier_id: string | number; supplier_name: string; lead_time_days: number }>(
        `SELECT supplier_id, supplier_name, lead_time_days
         FROM public.suppliers
         WHERE org_id = $1 AND supplier_id = $2
         LIMIT 1`,
        [ctx.orgId, input.supplierId],
      );
      if (supRes.rowCount === 0) {
        return { error: "Supplier not found for this company." as const };
      }

      const resolvedLines: Array<{
        productId: number;
        sku: string;
        productName: string;
        quantity: number;
        unitCost: number;
      }> = [];
      for (const item of input.items) {
        const prodRes = await db.query<{
          product_id: string | number;
          sku: string;
          product_name: string;
          unit_cost: string | number;
          primary_supplier_id: string | number;
        }>(
          `SELECT product_id, sku, product_name, unit_cost, primary_supplier_id
           FROM public.products
           WHERE org_id = $1 AND product_id = $2
           LIMIT 1`,
          [ctx.orgId, item.productId],
        );
        if (prodRes.rowCount === 0) {
          return { error: `Product not found (${item.productId}).` as const };
        }
        const p = prodRes.rows[0];
        resolvedLines.push({
          productId: Number(p.product_id),
          sku: p.sku,
          productName: p.product_name,
          quantity: item.quantity,
          unitCost: Number(p.unit_cost),
        });
      }

      const totalCost = resolvedLines.reduce(
        (sum, l) => sum + l.quantity * l.unitCost,
        0,
      );
      const isManager = ctx.role === "owner" || ctx.role === "admin";
      const status =
        totalCost > settings.approvalRequiredOver && !isManager
          ? "pending_approval"
          : "ordered";
      const approvedBy = status === "ordered" && isManager ? ctx.userId : null;
      const poId = `PO-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
      const cleanNotes = sanitizeUntrustedText(input.notes ?? "", 300);

      await db.query(
        `INSERT INTO public.purchase_orders
           (org_id, po_id, supplier_id, status, created_by_user_id, approved_by_user_id, expected_delivery_date, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8)`,
        [
          ctx.orgId,
          poId,
          input.supplierId,
          status,
          ctx.userId,
          approvedBy,
          input.expectedDeliveryDate ?? null,
          cleanNotes,
        ],
      );

      for (const line of resolvedLines) {
        await db.query(
          `INSERT INTO public.purchase_order_items
             (org_id, po_id, product_id, quantity, unit_cost)
           VALUES ($1, $2, $3, $4, $5)`,
          [ctx.orgId, poId, line.productId, line.quantity, line.unitCost],
        );
      }

      return { poId, status };
    },
    deps?.hyperdriveBindings,
  );
}

export function registerInventoryTools(
  server: McpServer,
  resolveCtx: () => Promise<TenantContext>,
  deps: InventoryDeps = {},
) {
  registerWidgetResource(server, "StockTable", STOCK_TABLE_URI, STOCK_TABLE_HTML);
  registerWidgetResource(server, "ReorderForm", REORDER_FORM_URI, REORDER_FORM_HTML);
  registerWidgetResource(server, "PurchaseOrderCard", PO_CARD_URI, PO_CARD_HTML);
  registerWidgetResource(server, "InventoryKpis", INVENTORY_KPIS_URI, INVENTORY_KPIS_HTML);

  registerAppTool(
    server,
    "list_stock",
    {
      title: "View Inventory Stock Table",
      description:
        "Show warehouse inventory stock levels, low-stock flags, warehouse bin locations, suppliers, and reorder quantities in the StockTable widget.",
      inputSchema: z.object({
        low_stock_only: z.boolean().default(false),
        category: z.string().trim().max(80).optional(),
        search: z.string().trim().max(120).optional(),
        limit: z.number().int().min(1).max(100).default(50),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: STOCK_TABLE_URI } },
    },
    async ({ low_stock_only, category, search, limit }) => {
      const ctx = await resolveCtx();
      const companyDeps: CompanyDeps = { kv: getKv(deps), hyperdriveBindings: deps.hyperdriveBindings };
      const { settings } = await loadCompanySettings(ctx, companyDeps);

      const conditions = ["p.org_id = $1"];
      const params: unknown[] = [ctx.orgId];

      if (low_stock_only) {
        conditions.push("p.on_hand_qty <= p.reorder_point");
      }
      if (category) {
        params.push(category);
        conditions.push(`LOWER(p.category) = LOWER($${params.length})`);
      }
      if (search) {
        params.push(`%${search}%`);
        conditions.push(`(p.product_name ILIKE $${params.length} OR p.sku ILIKE $${params.length})`);
      }
      params.push(limit);

      const rows = await queryTenant<StockRow>(
        ctx,
        `SELECT p.product_id, p.sku, p.product_name, p.category,
                p.primary_supplier_id, s.supplier_name, p.warehouse_location,
                p.unit_cost, p.on_hand_qty, p.reorder_point, p.reorder_qty
         FROM public.products p
         INNER JOIN public.suppliers s
           ON s.org_id = p.org_id AND s.supplier_id = p.primary_supplier_id
         WHERE ${conditions.join(" AND ")}
         ORDER BY (p.on_hand_qty <= p.reorder_point) DESC, p.on_hand_qty ASC, p.product_name ASC
         LIMIT $${params.length}`,
        params,
        deps.hyperdriveBindings,
      );

      const items = rows.map((r) => {
        const onHand = Number(r.on_hand_qty);
        const reorderPoint = Number(r.reorder_point);
        return {
          productId: Number(r.product_id),
          sku: r.sku,
          productName: r.product_name,
          category: r.category,
          supplierId: Number(r.primary_supplier_id),
          supplierName: r.supplier_name,
          warehouseLocation: r.warehouse_location,
          unitCost: Number(r.unit_cost),
          onHandQty: onHand,
          reorderPoint,
          reorderQty: Number(r.reorder_qty),
          lowStock: onHand <= reorderPoint,
          stockValue: Number((onHand * Number(r.unit_cost)).toFixed(2)),
        };
      });

      const payload = {
        orgId: ctx.orgId,
        currency: settings.currency,
        totalReturned: items.length,
        lowStockCount: items.filter((i) => i.lowStock).length,
        items,
      };

      return {
        structuredContent: payload,
        content: [{
          type: "text" as const,
          text: `Returned ${items.length} inventory SKUs (${payload.lowStockCount} at/below reorder point) for ${ctx.orgId}.`,
        }],
        _meta: { ui: { resourceUri: STOCK_TABLE_URI } },
      };
    },
  );

  server.registerTool(
    "get_product",
    {
      title: "Get Product & Recent Movements",
      description: "Inspect a single SKU or product by ID along with its recent stock movements for the signed-in company.",
      inputSchema: z.object({
        product_id: z.number().int().positive(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ product_id }) => {
      const ctx = await resolveCtx();
      const details = await withTenantDb(
        ctx,
        async (db) => {
          const prod = await db.query<StockRow>(
            `SELECT p.product_id, p.sku, p.product_name, p.category,
                    p.primary_supplier_id, s.supplier_name, p.warehouse_location,
                    p.unit_cost, p.on_hand_qty, p.reorder_point, p.reorder_qty
             FROM public.products p
             INNER JOIN public.suppliers s
               ON s.org_id = p.org_id AND s.supplier_id = p.primary_supplier_id
             WHERE p.org_id = $1 AND p.product_id = $2
             LIMIT 1`,
            [ctx.orgId, product_id],
          );
          if (prod.rowCount === 0) return null;
          const moves = await db.query<{
            movement_id: string | number;
            movement_type: string;
            quantity_delta: number;
            reference_code: string;
            notes: string;
            actor_user_id: string;
            created_at: unknown;
          }>(
            `SELECT movement_id, movement_type, quantity_delta, reference_code, notes, actor_user_id, created_at
             FROM public.stock_movements
             WHERE org_id = $1 AND product_id = $2
             ORDER BY created_at DESC, movement_id DESC
             LIMIT 15`,
            [ctx.orgId, product_id],
          );
          const r = prod.rows[0];
          return {
            product: {
              productId: Number(r.product_id),
              sku: r.sku,
              productName: r.product_name,
              category: r.category,
              supplierId: Number(r.primary_supplier_id),
              supplierName: r.supplier_name,
              warehouseLocation: r.warehouse_location,
              unitCost: Number(r.unit_cost),
              onHandQty: Number(r.on_hand_qty),
              reorderPoint: Number(r.reorder_point),
              reorderQty: Number(r.reorder_qty),
            },
            movements: moves.rows.map((m) => ({
              movementId: Number(m.movement_id),
              movementType: m.movement_type,
              quantityDelta: Number(m.quantity_delta),
              referenceCode: m.reference_code,
              notes: sanitizeUntrustedText(m.notes, 200),
              actorUserId: m.actor_user_id,
              createdAt: formatIso(m.created_at),
            })),
            untrustedFields: ["movements[].notes"],
            securityNotice: UNTRUSTED_DATA_NOTICE,
          };
        },
        deps.hyperdriveBindings,
      );

      if (!details) return toolError("Product not found.");
      return {
        structuredContent: details,
        content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }],
      };
    },
  );

  server.registerTool(
    "list_suppliers",
    {
      title: "List Suppliers (KV Cached)",
      description: "List active approved suppliers for the signed-in company (cached per tenant in Workers KV for 60s).",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      const ctx = await resolveCtx();
      const loaded = await loadSuppliersCached(ctx, deps);
      const payload = {
        orgId: ctx.orgId,
        source: loaded.source,
        suppliers: loaded.suppliers,
        untrustedFields: ["suppliers[].notes"],
        securityNotice: UNTRUSTED_DATA_NOTICE,
      };
      return {
        structuredContent: payload,
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
      };
    },
  );

  server.registerTool(
    "create_supplier",
    {
      title: "Add Supplier (Manager/Admin Only)",
      description: "Manager/Admin-only: add a supplier for the signed-in company and invalidate KV supplier cache.",
      inputSchema: z.object({
        supplier_name: z.string().trim().min(2).max(120),
        contact_email: z.string().trim().email().max(180).transform((s) => s.toLowerCase()),
        lead_time_days: z.number().int().min(0).max(180).default(5),
        payment_terms: z.string().trim().min(2).max(60).default("Net 30"),
        notes: z.string().trim().max(300).default(""),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ supplier_name, contact_email, lead_time_days, payment_terms, notes }) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      try {
        assertAdmin(ctx);
      } catch (err) {
        if (err instanceof TenantAccessError) return toolError(err.message);
        throw err;
      }

      const created = await withTenantDb(
        ctx,
        async (db) => {
          const res = await db.query<SupplierRow>(
            `INSERT INTO public.suppliers
               (org_id, supplier_name, contact_email, lead_time_days, payment_terms, notes)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING supplier_id, supplier_name, contact_email, lead_time_days, payment_terms, notes`,
            [
              ctx.orgId,
              supplier_name,
              contact_email,
              lead_time_days,
              payment_terms,
              sanitizeUntrustedText(notes, 300),
            ],
          );
          return res.rows[0];
        },
        deps.hyperdriveBindings,
      );

      await getKv(deps).delete(tenantKey(ctx, "suppliers"));
      return {
        structuredContent: {
          orgId: ctx.orgId,
          supplierId: Number(created.supplier_id),
          supplierName: created.supplier_name,
          contactEmail: created.contact_email,
          leadTimeDays: Number(created.lead_time_days),
          paymentTerms: created.payment_terms,
        },
        content: [{
          type: "text" as const,
          text: `Added supplier "${created.supplier_name}" (ID ${created.supplier_id}) and refreshed supplier cache.`,
        }],
      };
    },
  );

  registerAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open Reorder Purchase Form",
      description:
        "Show an interactive ReorderForm widget pre-populated with suppliers, low-stock SKUs, and suggested reorder quantities so staff can submit a purchase order.",
      inputSchema: z.object({
        product_id: z.number().int().positive().optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: REORDER_FORM_URI } },
    },
    async ({ product_id }) => {
      const ctx = await resolveCtx();
      const companyDeps: CompanyDeps = { kv: getKv(deps), hyperdriveBindings: deps.hyperdriveBindings };
      const [{ settings }, { suppliers }, products] = await Promise.all([
        loadCompanySettings(ctx, companyDeps),
        loadSuppliersCached(ctx, deps),
        queryTenant<StockRow>(
          ctx,
          `SELECT p.product_id, p.sku, p.product_name, p.category,
                  p.primary_supplier_id, s.supplier_name, p.warehouse_location,
                  p.unit_cost, p.on_hand_qty, p.reorder_point, p.reorder_qty
           FROM public.products p
           INNER JOIN public.suppliers s
             ON s.org_id = p.org_id AND s.supplier_id = p.primary_supplier_id
           WHERE p.org_id = $1
           ORDER BY (p.on_hand_qty <= p.reorder_point) DESC, p.product_name ASC
           LIMIT 50`,
          [ctx.orgId],
          deps.hyperdriveBindings,
        ),
      ]);

      const payload = {
        orgId: ctx.orgId,
        currency: settings.currency,
        approvalRequiredOver: settings.approvalRequiredOver,
        selectedProductId: product_id ?? null,
        suppliers,
        products: products.map((r) => ({
          productId: Number(r.product_id),
          sku: r.sku,
          productName: r.product_name,
          supplierId: Number(r.primary_supplier_id),
          supplierName: r.supplier_name,
          unitCost: Number(r.unit_cost),
          onHandQty: Number(r.on_hand_qty),
          reorderPoint: Number(r.reorder_point),
          reorderQty: Number(r.reorder_qty),
          lowStock: Number(r.on_hand_qty) <= Number(r.reorder_point),
        })),
      };

      return {
        structuredContent: payload,
        content: [{
          type: "text" as const,
          text: `Loaded ReorderForm with ${payload.suppliers.length} suppliers and ${payload.products.length} products (currency: ${settings.currency}).`,
        }],
        _meta: { ui: { resourceUri: REORDER_FORM_URI } },
      };
    },
  );

  registerAppTool(
    server,
    "create_purchase_order",
    {
      title: "Create Purchase Order",
      description:
        "Create a supplier purchase order for one or more SKUs and display the PurchaseOrderCard widget. Orders above company approval limit placed by staff start as pending_approval.",
      inputSchema: z.object({
        supplier_id: z.number().int().positive(),
        items: z
          .array(
            z.object({
              product_id: z.number().int().positive(),
              quantity: z.number().int().min(1).max(100000),
            }),
          )
          .min(1)
          .max(50),
        expected_delivery_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        notes: z.string().trim().max(300).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async ({ supplier_id, items, expected_delivery_date, notes }) => {
      const started = Date.now();
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      const created = await executeCreatePurchaseOrder(
        ctx,
        {
          supplierId: supplier_id,
          items: items.map((i) => ({ productId: i.product_id, quantity: i.quantity })),
          expectedDeliveryDate: expected_delivery_date,
          notes,
        },
        deps,
      );

      if ("error" in created) {
        return toolError(created.error ?? "Failed to create purchase order.");
      }

      const poDetails = await fetchPurchaseOrderDetails(ctx, created.poId, deps);
      emitAuditLog(
        {
          orgId: ctx.orgId,
          actorId: ctx.userId,
          actorType: "user",
          role: ctx.role,
          tool: "create_purchase_order",
          outcome: "allowed",
          durationMs: Date.now() - started,
          requestId: crypto.randomUUID(),
        },
        deps.auditSink,
      );

      return {
        structuredContent: poDetails as unknown as Record<string, unknown>,
        content: [{
          type: "text" as const,
          text: `Created purchase order ${created.poId} (status=${created.status}).`,
        }],
        _meta: { ui: { resourceUri: PO_CARD_URI } },
      };
    },
  );

  server.registerTool(
    "list_purchase_orders",
    {
      title: "List Purchase Orders",
      description: "List supplier purchase orders for the signed-in company with optional status filter.",
      inputSchema: z.object({
        status: z.enum(["pending_approval", "ordered", "received", "cancelled"]).optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ status, limit }) => {
      const ctx = await resolveCtx();
      const conds = ["po.org_id = $1"];
      const params: unknown[] = [ctx.orgId];
      if (status) {
        params.push(status);
        conds.push(`po.status = $${params.length}`);
      }
      params.push(limit);

      const rows = await queryTenant<{
        po_id: string;
        supplier_id: string | number;
        supplier_name: string;
        status: string;
        total_cost: string | number;
        line_count: string | number;
        created_at: unknown;
      }>(
        ctx,
        `SELECT po.po_id, po.supplier_id, s.supplier_name, po.status,
                COALESCE(SUM(i.quantity * i.unit_cost), 0)::float8 AS total_cost,
                COUNT(i.po_item_id)::int AS line_count,
                po.created_at
         FROM public.purchase_orders po
         INNER JOIN public.suppliers s
           ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
         LEFT JOIN public.purchase_order_items i
           ON i.org_id = po.org_id AND i.po_id = po.po_id
         WHERE ${conds.join(" AND ")}
         GROUP BY po.org_id, po.po_id, po.supplier_id, s.supplier_name, po.status, po.created_at
         ORDER BY po.created_at DESC
         LIMIT $${params.length}`,
        params,
        deps.hyperdriveBindings,
      );

      const purchaseOrders = rows.map((r) => ({
        poId: r.po_id,
        supplierId: Number(r.supplier_id),
        supplierName: r.supplier_name,
        status: r.status,
        totalCost: Number(r.total_cost),
        lineCount: Number(r.line_count),
        createdAt: formatIso(r.created_at),
      }));

      return {
        structuredContent: { orgId: ctx.orgId, purchaseOrders },
        content: [{ type: "text" as const, text: JSON.stringify({ orgId: ctx.orgId, purchaseOrders }, null, 2) }],
      };
    },
  );

  registerAppTool(
    server,
    "get_purchase_order",
    {
      title: "Inspect Purchase Order Card",
      description: "Fetch a purchase order and its line items for the signed-in company and render the PurchaseOrderCard widget.",
      inputSchema: z.object({
        po_id: z.string().trim().min(1).max(80),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async ({ po_id }) => {
      const ctx = await resolveCtx();
      const po = await fetchPurchaseOrderDetails(ctx, po_id, deps);
      if (!po) return toolError("Purchase order not found.");
      return {
        structuredContent: po as unknown as Record<string, unknown>,
        content: [{ type: "text" as const, text: JSON.stringify(po, null, 2) }],
        _meta: { ui: { resourceUri: PO_CARD_URI } },
      };
    },
  );

  registerAppTool(
    server,
    "approve_purchase_order",
    {
      title: "Approve Purchase Order (Manager/Admin)",
      description: "Manager/Admin-only: approve a purchase order awaiting approval so stock can be ordered and received.",
      inputSchema: z.object({
        po_id: z.string().trim().min(1).max(80),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async ({ po_id }) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      try {
        assertAdmin(ctx);
      } catch (err) {
        if (err instanceof TenantAccessError) return toolError(err.message);
        throw err;
      }

      const updated = await withTenantDb(
        ctx,
        async (db) => {
          const res = await db.query<{ status: string }>(
            `UPDATE public.purchase_orders
             SET status = 'ordered',
                 approved_by_user_id = $3,
                 updated_at = NOW()
             WHERE org_id = $1 AND po_id = $2 AND status = 'pending_approval'
             RETURNING status`,
            [ctx.orgId, po_id, ctx.userId],
          );
          return res.rowCount;
        },
        deps.hyperdriveBindings,
      );

      if (!updated) {
        return toolError("Purchase order not found or not in pending_approval status.");
      }
      const po = await fetchPurchaseOrderDetails(ctx, po_id, deps);
      return {
        structuredContent: po as unknown as Record<string, unknown>,
        content: [{ type: "text" as const, text: `Approved purchase order ${po_id}.` }],
        _meta: { ui: { resourceUri: PO_CARD_URI } },
      };
    },
  );

  server.registerTool(
    "receive_stock",
    {
      title: "Receive Purchase Order Stock",
      description:
        "Mark an ordered purchase order as received, increment on-hand SKU quantities atomically, and log receipt movements in Postgres.",
      inputSchema: z.object({
        po_id: z.string().trim().min(1).max(80),
        notes: z.string().trim().max(300).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ po_id, notes }) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      const cleanNotes = sanitizeUntrustedText(notes ?? "PO delivery received", 300);
      const outcome = await withTenantDb(
        ctx,
        async (db) => {
          const po = await db.query<{ status: string }>(
            `SELECT status FROM public.purchase_orders WHERE org_id = $1 AND po_id = $2 FOR UPDATE`,
            [ctx.orgId, po_id],
          );
          if (po.rowCount === 0) return { error: "Purchase order not found." as const };
          if (po.rows[0].status !== "ordered") {
            return { error: `Cannot receive purchase order in status "${po.rows[0].status}".` as const };
          }

          const lines = await db.query<{ product_id: string | number; quantity: number }>(
            `SELECT product_id, quantity FROM public.purchase_order_items WHERE org_id = $1 AND po_id = $2`,
            [ctx.orgId, po_id],
          );

          for (const line of lines.rows) {
            await db.query(
              `UPDATE public.products
               SET on_hand_qty = on_hand_qty + $3
               WHERE org_id = $1 AND product_id = $2`,
              [ctx.orgId, line.product_id, line.quantity],
            );
            await db.query(
              `INSERT INTO public.stock_movements
                 (org_id, product_id, movement_type, quantity_delta, reference_code, notes, actor_user_id)
               VALUES ($1, $2, 'receipt', $3, $4, $5, $6)`,
              [ctx.orgId, line.product_id, line.quantity, po_id, cleanNotes, ctx.userId],
            );
          }

          await db.query(
            `UPDATE public.purchase_orders SET status = 'received', updated_at = NOW() WHERE org_id = $1 AND po_id = $2`,
            [ctx.orgId, po_id],
          );

          return { ok: true as const, linesUpdated: lines.rowCount };
        },
        deps.hyperdriveBindings,
      );

      if ("error" in outcome) return toolError(outcome.error ?? "Failed to receive stock.");
      return {
        structuredContent: { orgId: ctx.orgId, poId: po_id, status: "received", linesUpdated: outcome.linesUpdated },
        content: [{
          type: "text" as const,
          text: `Received purchase order ${po_id}; updated on-hand counts for ${outcome.linesUpdated} SKU line(s).`,
        }],
      };
    },
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel Purchase Order (Manager/Admin, Confirmed)",
      description:
        "Manager/Admin-only: cancel an open purchase order (pending_approval or ordered). Irreversible: requires explicit confirmation typing CANCEL.",
      inputSchema: z.object({
        po_id: z.string().trim().min(1).max(80),
        reason: z.string().trim().min(3).max(200),
        confirm_token: z.string().trim().min(1).max(2000).optional(),
        confirm_phrase: z.string().trim().min(1).max(200).optional(),
        use_elicitation: z.boolean().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ po_id, reason, confirm_token, confirm_phrase, use_elicitation }, extra) => {
      const started = Date.now();
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      try {
        assertAdmin(ctx);
      } catch (err) {
        if (err instanceof TenantAccessError) return toolError(err.message);
        throw err;
      }

      const existing = await fetchPurchaseOrderDetails(ctx, po_id, deps);
      if (!existing) return toolError("Purchase order not found.");
      if (existing.status === "received" || existing.status === "cancelled") {
        return toolError(`Cannot cancel purchase order already in status "${existing.status}".`);
      }

      const codec = deps.confirmationCodec ?? createDestructiveStateCodec();
      const gate = await enforceDestructiveConfirmation({
        ctx,
        codec,
        toolName: "cancel_purchase_order",
        args: { po_id, reason },
        expectedPhrase: "CANCEL",
        summaryMessage: `Permanently cancel purchase order ${po_id} with ${existing.supplierName}.`,
        confirmToken: confirm_token,
        confirmPhrase: confirm_phrase,
        useElicitation: use_elicitation,
        mcpReq: (extra as { mcpReq?: { requestState?: <T>() => T | undefined; inputResponses?: Record<string, unknown> } } | undefined)?.mcpReq,
      });

      if (!gate.confirmed) {
        const isErr = "isError" in gate.response && gate.response.isError === true;
        emitAuditLog(
          { orgId: ctx.orgId, actorId: ctx.userId, actorType: "user", role: ctx.role, tool: "cancel_purchase_order", outcome: isErr ? "denied" : "confirmation_required", durationMs: Date.now() - started, requestId: crypto.randomUUID() },
          deps.auditSink,
        );
        return gate.response as ReturnType<typeof toolError>;
      }

      await withTenantDb(
        ctx,
        async (db) => {
          await db.query(
            `UPDATE public.purchase_orders
             SET status = 'cancelled', notes = $3, updated_at = NOW()
             WHERE org_id = $1 AND po_id = $2`,
            [ctx.orgId, po_id, sanitizeUntrustedText(`Cancelled: ${reason}`, 300)],
          );
        },
        deps.hyperdriveBindings,
      );

      emitAuditLog(
        { orgId: ctx.orgId, actorId: ctx.userId, actorType: "user", role: ctx.role, tool: "cancel_purchase_order", outcome: "allowed", durationMs: Date.now() - started, requestId: crypto.randomUUID() },
        deps.auditSink,
      );

      return {
        structuredContent: { orgId: ctx.orgId, poId: po_id, status: "cancelled" },
        content: [{ type: "text" as const, text: `Cancelled purchase order ${po_id}.` }],
      };
    },
  );

  server.registerTool(
    "adjust_stock",
    {
      title: "Adjust Stock Count (Manager/Admin)",
      description:
        "Manager/Admin-only: apply an inventory count correction (positive cycle count or negative write-off). Negative stock write-offs require explicit WRITEOFF confirmation.",
      inputSchema: z.object({
        product_id: z.number().int().positive(),
        quantity_delta: z.number().int().refine((n) => n !== 0 && Math.abs(n) <= 50000, "Non-zero delta <= 50000 required."),
        reason: z.string().trim().min(3).max(200),
        confirm_token: z.string().trim().min(1).max(2000).optional(),
        confirm_phrase: z.string().trim().min(1).max(200).optional(),
        use_elicitation: z.boolean().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ product_id, quantity_delta, reason, confirm_token, confirm_phrase, use_elicitation }, extra) => {
      const started = Date.now();
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      try {
        assertAdmin(ctx);
      } catch (err) {
        if (err instanceof TenantAccessError) return toolError(err.message);
        throw err;
      }

      if (quantity_delta < 0) {
        const codec = deps.confirmationCodec ?? createDestructiveStateCodec();
        const gate = await enforceDestructiveConfirmation({
          ctx,
          codec,
          toolName: "adjust_stock",
          args: { product_id, quantity_delta, reason },
          expectedPhrase: "WRITEOFF",
          summaryMessage: `Write off ${Math.abs(quantity_delta)} units from SKU #${product_id} (${reason}).`,
          confirmToken: confirm_token,
          confirmPhrase: confirm_phrase,
          useElicitation: use_elicitation,
          mcpReq: (extra as { mcpReq?: { requestState?: <T>() => T | undefined; inputResponses?: Record<string, unknown> } } | undefined)?.mcpReq,
        });
        if (!gate.confirmed) {
          return gate.response as ReturnType<typeof toolError>;
        }
      }

      const outcome = await withTenantDb(
        ctx,
        async (db) => {
          const cur = await db.query<{ on_hand_qty: number; sku: string }>(
            `SELECT on_hand_qty, sku FROM public.products WHERE org_id = $1 AND product_id = $2 FOR UPDATE`,
            [ctx.orgId, product_id],
          );
          if (cur.rowCount === 0) return { error: "Product not found." as const };
          const nextQty = Number(cur.rows[0].on_hand_qty) + quantity_delta;
          if (nextQty < 0) {
            return { error: `Cannot reduce stock below zero (on hand: ${cur.rows[0].on_hand_qty}).` as const };
          }
          await db.query(
            `UPDATE public.products SET on_hand_qty = $3 WHERE org_id = $1 AND product_id = $2`,
            [ctx.orgId, product_id, nextQty],
          );
          await db.query(
            `INSERT INTO public.stock_movements
               (org_id, product_id, movement_type, quantity_delta, reference_code, notes, actor_user_id)
             VALUES ($1, $2, 'adjustment', $3, 'CYCLE-ADJ', $4, $5)`,
            [ctx.orgId, product_id, quantity_delta, sanitizeUntrustedText(reason, 200), ctx.userId],
          );
          return { sku: cur.rows[0].sku, previousQty: Number(cur.rows[0].on_hand_qty), newQty: nextQty };
        },
        deps.hyperdriveBindings,
      );

      if ("error" in outcome) return toolError(outcome.error ?? "Stock adjustment failed.");
      emitAuditLog(
        { orgId: ctx.orgId, actorId: ctx.userId, actorType: "user", role: ctx.role, tool: "adjust_stock", outcome: "allowed", durationMs: Date.now() - started, requestId: crypto.randomUUID() },
        deps.auditSink,
      );

      return {
        structuredContent: { orgId: ctx.orgId, productId: product_id, ...outcome },
        content: [{
          type: "text" as const,
          text: `Adjusted ${outcome.sku}: ${outcome.previousQty} -> ${outcome.newQty} (${quantity_delta > 0 ? `+${quantity_delta}` : quantity_delta}).`,
        }],
      };
    },
  );

  server.registerTool(
    "list_stock_movements",
    {
      title: "List Recent Stock Movements",
      description: "Read the signed-in company's recent inventory receipts, issues, and adjustments.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(20),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ limit }) => {
      const ctx = await resolveCtx();
      const rows = await queryTenant<{
        movement_id: string | number;
        sku: string;
        product_name: string;
        movement_type: string;
        quantity_delta: number;
        reference_code: string;
        notes: string;
        created_at: unknown;
      }>(
        ctx,
        `SELECT m.movement_id, p.sku, p.product_name, m.movement_type, m.quantity_delta,
                m.reference_code, m.notes, m.created_at
         FROM public.stock_movements m
         INNER JOIN public.products p
           ON p.org_id = m.org_id AND p.product_id = m.product_id
         WHERE m.org_id = $1
         ORDER BY m.created_at DESC, m.movement_id DESC
         LIMIT $2`,
        [ctx.orgId, limit],
        deps.hyperdriveBindings,
      );

      const movements = rows.map((r) => ({
        movementId: Number(r.movement_id),
        sku: r.sku,
        productName: r.product_name,
        movementType: r.movement_type,
        quantityDelta: Number(r.quantity_delta),
        referenceCode: r.reference_code,
        notes: sanitizeUntrustedText(r.notes, 200),
        createdAt: formatIso(r.created_at),
      }));

      return {
        structuredContent: { orgId: ctx.orgId, movements, untrustedFields: ["movements[].notes"], securityNotice: UNTRUSTED_DATA_NOTICE },
        content: [{ type: "text" as const, text: JSON.stringify({ orgId: ctx.orgId, movements }, null, 2) }],
      };
    },
  );

  // Extra #1: UserState Durable Object Purchase-Order Drafts
  server.registerTool(
    "add_to_po_draft",
    {
      title: "Add SKU to Purchase Order Draft",
      description: "Add or update an item inside your strongly consistent UserState Durable Object PO draft before submitting.",
      inputSchema: z.object({
        product_id: z.number().int().positive(),
        quantity: z.number().int().min(1).max(100000),
        replace_quantity: z.boolean().default(false),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ product_id, quantity, replace_quantity }) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      const prod = await queryTenant<{
        product_id: string | number;
        sku: string;
        product_name: string;
        unit_cost: string | number;
        primary_supplier_id: string | number;
        supplier_name: string;
      }>(
        ctx,
        `SELECT p.product_id, p.sku, p.product_name, p.unit_cost, p.primary_supplier_id, s.supplier_name
         FROM public.products p
         INNER JOIN public.suppliers s
           ON s.org_id = p.org_id AND s.supplier_id = p.primary_supplier_id
         WHERE p.org_id = $1 AND p.product_id = $2
         LIMIT 1`,
        [ctx.orgId, product_id],
        deps.hyperdriveBindings,
      );

      if (!prod[0]) return toolError("Product not found for this company.");
      const p = prod[0];
      try {
        const draft = await getUserStateStub(ctx, deps).addToDraft({
          supplierId: String(p.primary_supplier_id),
          supplierName: p.supplier_name,
          productId: String(p.product_id),
          sku: p.sku,
          productName: p.product_name,
          unitCost: String(p.unit_cost),
          quantity,
          replaceQuantity: replace_quantity,
        });
        return {
          structuredContent: { orgId: ctx.orgId, draft },
          content: [{ type: "text" as const, text: JSON.stringify({ orgId: ctx.orgId, draft }, null, 2) }],
        };
      } catch (err) {
        return toolError(redactSecrets(err instanceof Error ? err.message : "Failed to update PO draft."));
      }
    },
  );

  server.registerTool(
    "view_po_draft",
    {
      title: "View Active Purchase Order Draft",
      description: "Read the caller's active per-user UserState PO draft without modifying state.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      const ctx = await resolveCtx();
      const draft = await getUserStateStub(ctx, deps).getDraft();
      return {
        structuredContent: { orgId: ctx.orgId, hasDraft: draft !== null, draft },
        content: [{ type: "text" as const, text: JSON.stringify({ orgId: ctx.orgId, hasDraft: draft !== null, draft }, null, 2) }],
      };
    },
  );

  server.registerTool(
    "clear_po_draft",
    {
      title: "Clear Purchase Order Draft",
      description: "Discard all items in the caller's active UserState PO draft.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;
      const cleared = await getUserStateStub(ctx, deps).clearDraft();
      return {
        structuredContent: { orgId: ctx.orgId, cleared },
        content: [{ type: "text" as const, text: cleared ? "Cleared active PO draft." : "No active PO draft to clear." }],
      };
    },
  );

  registerAppTool(
    server,
    "submit_po_draft",
    {
      title: "Submit Purchase Order Draft",
      description: "Convert the caller's UserState PO draft into a real Neon purchase order and show the PurchaseOrderCard widget.",
      inputSchema: z.object({
        notes: z.string().trim().max(300).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async ({ notes }) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      const stub = getUserStateStub(ctx, deps);
      const draft = await stub.getDraft();
      if (!draft || !draft.supplierId || draft.items.length === 0) {
        return toolError("Your PO draft is empty. Call add_to_po_draft first.");
      }

      const created = await executeCreatePurchaseOrder(
        ctx,
        {
          supplierId: Number(draft.supplierId),
          items: draft.items.map((i) => ({ productId: Number(i.productId), quantity: i.quantity })),
          notes,
        },
        deps,
      );
      if ("error" in created) return toolError(created.error ?? "Failed to submit PO draft.");

      await stub.clearDraft(draft.draftId);
      const po = await fetchPurchaseOrderDetails(ctx, created.poId, deps);
      return {
        structuredContent: po as unknown as Record<string, unknown>,
        content: [{ type: "text" as const, text: `Submitted PO draft into purchase order ${created.poId} (status=${created.status}).` }],
        _meta: { ui: { resourceUri: PO_CARD_URI } },
      };
    },
  );

  registerAppTool(
    server,
    "get_inventory_kpis",
    {
      title: "View Inventory KPIs Dashboard",
      description:
        "Show overall warehouse KPIs (total stock valuation, SKU count, low-stock alerts, open PO pipeline, active UserState PO draft, and supplier breakdown) in the InventoryKpis widget.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: INVENTORY_KPIS_URI } },
    },
    async () => {
      const ctx = await resolveCtx();
      const companyDeps: CompanyDeps = { kv: getKv(deps), hyperdriveBindings: deps.hyperdriveBindings };
      const [{ settings }, draft, summary] = await Promise.all([
        loadCompanySettings(ctx, companyDeps),
        getUserStateStub(ctx, deps).getDraft(),
        withTenantDb(
          ctx,
          async (db) => {
            const skuRes = await db.query<{
              sku_count: string | number;
              total_units: string | number;
              total_value: string | number;
              low_stock_count: string | number;
            }>(
              `SELECT COUNT(*)::int AS sku_count,
                      COALESCE(SUM(on_hand_qty), 0)::int AS total_units,
                      COALESCE(SUM(on_hand_qty * unit_cost), 0)::float8 AS total_value,
                      COUNT(*) FILTER (WHERE on_hand_qty <= reorder_point)::int AS low_stock_count
               FROM public.products
               WHERE org_id = $1`,
              [ctx.orgId],
            );
            const poRes = await db.query<{
              open_pos: string | number;
              pending_approval: string | number;
              open_po_value: string | number;
            }>(
              `SELECT COUNT(DISTINCT po.po_id) FILTER (WHERE po.status IN ('pending_approval', 'ordered'))::int AS open_pos,
                      COUNT(DISTINCT po.po_id) FILTER (WHERE po.status = 'pending_approval')::int AS pending_approval,
                      COALESCE(SUM(i.quantity * i.unit_cost) FILTER (WHERE po.status IN ('pending_approval', 'ordered')), 0)::float8 AS open_po_value
               FROM public.purchase_orders po
               LEFT JOIN public.purchase_order_items i
                 ON i.org_id = po.org_id AND i.po_id = po.po_id
               WHERE po.org_id = $1`,
              [ctx.orgId],
            );
            const supRes = await db.query<{
              supplier_name: string;
              sku_count: string | number;
              stock_value: string | number;
            }>(
              `SELECT s.supplier_name,
                      COUNT(p.product_id)::int AS sku_count,
                      COALESCE(SUM(p.on_hand_qty * p.unit_cost), 0)::float8 AS stock_value
               FROM public.suppliers s
               LEFT JOIN public.products p
                 ON p.org_id = s.org_id AND p.primary_supplier_id = s.supplier_id
               WHERE s.org_id = $1
               GROUP BY s.supplier_id, s.supplier_name
               ORDER BY stock_value DESC, s.supplier_name ASC
               LIMIT 5`,
              [ctx.orgId],
            );
            return {
              sku: skuRes.rows[0] ?? { sku_count: 0, total_units: 0, total_value: 0, low_stock_count: 0 },
              po: poRes.rows[0] ?? { open_pos: 0, pending_approval: 0, open_po_value: 0 },
              topSuppliers: supRes.rows.map((r) => ({
                supplierName: r.supplier_name,
                skuCount: Number(r.sku_count),
                stockValue: Number(r.stock_value),
              })),
            };
          },
          deps.hyperdriveBindings,
        ),
      ]);

      const payload = {
        orgId: ctx.orgId,
        currency: settings.currency,
        kpis: {
          skuCount: Number(summary.sku.sku_count),
          totalUnitsOnHand: Number(summary.sku.total_units),
          totalStockValue: Number(Number(summary.sku.total_value).toFixed(2)),
          lowStockCount: Number(summary.sku.low_stock_count),
          openPoCount: Number(summary.po.open_pos),
          pendingApprovalCount: Number(summary.po.pending_approval),
          openPoValue: Number(Number(summary.po.open_po_value).toFixed(2)),
        },
        topSuppliers: summary.topSuppliers,
        activeDraft: {
          hasDraft: draft !== null,
          supplierName: draft?.supplierName ?? null,
          itemCount: draft?.items.length ?? 0,
        },
      };

      return {
        structuredContent: payload,
        content: [{
          type: "text" as const,
          text: `Inventory KPIs (${ctx.orgId}): ${payload.kpis.skuCount} SKUs, ${settings.currency} ${payload.kpis.totalStockValue.toLocaleString()} valuation, ${payload.kpis.lowStockCount} low-stock alerts, ${payload.kpis.openPoCount} open POs.`,
        }],
        _meta: { ui: { resourceUri: INVENTORY_KPIS_URI } },
      };
    },
  );
}
