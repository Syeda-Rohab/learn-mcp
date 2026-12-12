import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/widget.css";
import {
  extractToolPayload,
  sanitizeDisplayText,
  useMcpWidget,
  type ToolResultLike,
} from "../shared/useMcpWidget";
import { MetricTile, WidgetFrame, WidgetStateBox } from "../shared/WidgetPrimitives";

interface PoLineItem {
  productId: number;
  sku: string;
  productName: string;
  quantity: number;
  unitCost: number;
  lineTotal: number;
}

interface PurchaseOrderPayload {
  orgId: string;
  poId: string;
  supplierName: string;
  leadTimeDays: number;
  status: "pending_approval" | "ordered" | "received" | "cancelled";
  expectedDeliveryDate?: string | null;
  notes?: string;
  totalCost: number;
  items: PoLineItem[];
}

function PurchaseOrderCardWidget() {
  const { app, isConnected, loading, data, setData, error, setError } =
    useMcpWidget<PurchaseOrderPayload>("StockroomPurchaseOrderCard");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  async function approvePo() {
    if (!app || !data) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await app.callServerTool({
        name: "approve_purchase_order",
        arguments: { po_id: data.poId },
      });
      const parsed = extractToolPayload<PurchaseOrderPayload>(res as ToolResultLike);
      if (parsed.error) setError(parsed.error);
      else if (parsed.data) {
        setData(parsed.data);
        setNotice("Purchase order approved and ready for delivery.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to approve PO.");
    } finally {
      setBusy(false);
    }
  }

  async function receiveStock() {
    if (!app || !data) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await app.callServerTool({
        name: "receive_stock",
        arguments: { po_id: data.poId },
      });
      const parsed = extractToolPayload<{ status?: string }>(res as ToolResultLike);
      if (parsed.error) {
        setError(parsed.error);
      } else {
        setData({ ...data, status: "received" });
        setNotice("Delivery checked in and stock counts incremented.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to receive stock.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <WidgetFrame
      title={data ? `Purchase Order ${sanitizeDisplayText(data.poId, 32)}` : "Purchase Order"}
      orgId={data?.orgId}
      tier={data?.status}
      isConnected={isConnected}
      error={error}
      notice={notice}
    >
      {loading && !data ? (
        <WidgetStateBox text="Loading purchase order..." />
      ) : !data ? (
        <WidgetStateBox text="Select or create a purchase order to view line items." />
      ) : (
        <>
          <div className="kpi-grid">
            <MetricTile label="Supplier" value={sanitizeDisplayText(data.supplierName, 40)} sublabel={`${data.leadTimeDays}d lead time`} />
            <MetricTile label="Status" value={sanitizeDisplayText(data.status, 24)} tone={data.status === "received" ? "positive" : data.status === "cancelled" ? "negative" : "neutral"} />
            <MetricTile label="Order Total" value={`$${Number(data.totalCost).toLocaleString(undefined, { minimumFractionDigits: 2 })}`} />
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Product</th>
                  <th>Qty</th>
                  <th>Unit Cost</th>
                  <th>Subtotal</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((line) => (
                  <tr key={line.productId}>
                    <td><strong>{sanitizeDisplayText(line.sku, 24)}</strong></td>
                    <td>{sanitizeDisplayText(line.productName, 48)}</td>
                    <td>{line.quantity}</td>
                    <td>${line.unitCost.toFixed(2)}</td>
                    <td>${line.lineTotal.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {data.notes && (
            <div className="meta" style={{ marginTop: 8 }}>
              Note: {sanitizeDisplayText(data.notes, 180)}
            </div>
          )}

          <div className="controls" style={{ marginTop: 12 }}>
            {data.status === "pending_approval" && (
              <button onClick={approvePo} disabled={!isConnected || busy}>
                Approve PO (Manager)
              </button>
            )}
            {data.status === "ordered" && (
              <button onClick={receiveStock} disabled={!isConnected || busy}>
                Mark Received &amp; Restock
              </button>
            )}
          </div>
        </>
      )}
    </WidgetFrame>
  );
}

createRoot(document.getElementById("root")!).render(<PurchaseOrderCardWidget />);
