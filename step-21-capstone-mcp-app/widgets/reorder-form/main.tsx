import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/widget.css";
import {
  extractToolPayload,
  sanitizeDisplayText,
  useMcpWidget,
  type ToolResultLike,
} from "../shared/useMcpWidget";
import { WidgetFrame, WidgetStateBox } from "../shared/WidgetPrimitives";

interface SupplierOpt {
  supplierId: number;
  supplierName: string;
  leadTimeDays: number;
}

interface ProductOpt {
  productId: number;
  sku: string;
  productName: string;
  supplierId: number;
  supplierName: string;
  unitCost: number;
  onHandQty: number;
  reorderPoint: number;
  reorderQty: number;
  lowStock: boolean;
}

interface ReorderFormPayload {
  orgId: string;
  currency: string;
  approvalRequiredOver: number;
  selectedProductId: number | null;
  suppliers: SupplierOpt[];
  products: ProductOpt[];
}

function ReorderFormWidget() {
  const { app, isConnected, loading, data, error, setError } =
    useMcpWidget<ReorderFormPayload>("StockroomReorderForm");

  const [productId, setProductId] = useState<number>(0);
  const [supplierId, setSupplierId] = useState<number>(0);
  const [quantity, setQuantity] = useState<number>(25);
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!data?.products.length) return;
    const chosen =
      data.products.find((p) => p.productId === data.selectedProductId) ??
      data.products.find((p) => p.lowStock) ??
      data.products[0];
    if (chosen) {
      setProductId(chosen.productId);
      setSupplierId(chosen.supplierId);
      setQuantity(chosen.reorderQty);
    }
  }, [data]);

  const selectedProduct = useMemo(
    () => data?.products.find((p) => p.productId === productId) ?? null,
    [data, productId],
  );

  function handleProductChange(nextId: number) {
    setProductId(nextId);
    const prod = data?.products.find((p) => p.productId === nextId);
    if (prod) {
      setSupplierId(prod.supplierId);
      setQuantity(prod.reorderQty);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!app || !productId || !supplierId) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await app.callServerTool({
        name: "create_purchase_order",
        arguments: {
          supplier_id: supplierId,
          items: [{ product_id: productId, quantity: Math.max(1, Number(quantity)) }],
          notes: notes.trim() || undefined,
        },
      });
      const parsed = extractToolPayload<{ poId?: string; status?: string }>(res as ToolResultLike);
      if (parsed.error) {
        setError(parsed.error);
      } else {
        setNotice(
          `Created ${sanitizeDisplayText(parsed.data?.poId ?? "Purchase Order", 40)} (${sanitizeDisplayText(parsed.data?.status ?? "ordered", 24)}).`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit purchase order.");
    } finally {
      setSubmitting(false);
    }
  }

  const estimatedTotal = selectedProduct
    ? (selectedProduct.unitCost * Math.max(1, quantity)).toFixed(2)
    : "0.00";

  return (
    <WidgetFrame
      title="Reorder Purchase Order"
      orgId={data?.orgId}
      isConnected={isConnected}
      error={error}
      notice={notice}
    >
      {loading && !data ? (
        <WidgetStateBox text="Loading suppliers and low-stock SKUs..." />
      ) : !data || data.products.length === 0 ? (
        <WidgetStateBox text="No products configured in inventory yet." />
      ) : (
        <form onSubmit={handleSubmit}>
          <div style={{ display: "grid", gap: 10 }}>
            <div>
              <label className="meta">Product SKU</label>
              <select
                value={productId}
                onChange={(e) => handleProductChange(Number(e.target.value))}
              >
                {data.products.map((p) => (
                  <option key={p.productId} value={p.productId}>
                    {sanitizeDisplayText(`${p.sku} — ${p.productName} (${p.onHandQty} on hand)`, 80)}
                  </option>
                ))}
              </select>
            </div>

            <div className="kpi-grid">
              <div>
                <label className="meta">Supplier</label>
                <select
                  value={supplierId}
                  onChange={(e) => setSupplierId(Number(e.target.value))}
                >
                  {data.suppliers.map((s) => (
                    <option key={s.supplierId} value={s.supplierId}>
                      {sanitizeDisplayText(`${s.supplierName} (${s.leadTimeDays}d lead)`, 60)}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="meta">Quantity</label>
                <input
                  type="number"
                  min={1}
                  max={100000}
                  value={quantity}
                  onChange={(e) => setQuantity(Number(e.target.value))}
                />
              </div>
            </div>

            <div>
              <label className="meta">Warehouse Delivery Note (optional)</label>
              <input
                type="text"
                maxLength={200}
                placeholder="Urgent bay A4 restock..."
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>

            <div className="controls">
              <button type="submit" disabled={!isConnected || submitting}>
                {submitting ? "Creating PO..." : `Submit PO (${data.currency} ${estimatedTotal})`}
              </button>
              <span className="meta">
                Approval required above {sanitizeDisplayText(data.currency, 8)} {data.approvalRequiredOver}
              </span>
            </div>
          </div>
        </form>
      )}
    </WidgetFrame>
  );
}

createRoot(document.getElementById("root")!).render(<ReorderFormWidget />);
