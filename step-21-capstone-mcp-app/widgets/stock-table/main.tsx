import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/widget.css";
import {
  extractToolPayload,
  sanitizeDisplayText,
  useMcpWidget,
  type ToolResultLike,
} from "../shared/useMcpWidget";
import { MetricTile, WidgetFrame, WidgetStateBox } from "../shared/WidgetPrimitives";

interface StockItem {
  productId: number;
  sku: string;
  productName: string;
  category: string;
  supplierId: number;
  supplierName: string;
  warehouseLocation: string;
  unitCost: number;
  onHandQty: number;
  reorderPoint: number;
  reorderQty: number;
  lowStock: boolean;
  stockValue: number;
}

interface StockTablePayload {
  orgId: string;
  currency: string;
  totalReturned: number;
  lowStockCount: number;
  items: StockItem[];
}

function StockTableWidget() {
  const { app, isConnected, loading, data, setData, error, setError } =
    useMcpWidget<StockTablePayload>("StockroomStockTable");
  const [query, setQuery] = useState("");
  const [lowOnly, setLowOnly] = useState(false);
  const [busy, setBusy] = useState(false);

  const visibleItems = useMemo(() => {
    const items = data?.items ?? [];
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (lowOnly && !item.lowStock) return false;
      if (!q) return true;
      return (
        item.sku.toLowerCase().includes(q) ||
        item.productName.toLowerCase().includes(q) ||
        item.supplierName.toLowerCase().includes(q) ||
        item.warehouseLocation.toLowerCase().includes(q)
      );
    });
  }, [data, query, lowOnly]);

  async function refresh(nextLowOnly: boolean) {
    if (!app) return;
    setBusy(true);
    setLowOnly(nextLowOnly);
    setError(null);
    try {
      const res = await app.callServerTool({
        name: "list_stock",
        arguments: { low_stock_only: nextLowOnly, limit: 50 },
      });
      const parsed = extractToolPayload<StockTablePayload>(res as ToolResultLike);
      if (parsed.error) setError(parsed.error);
      else if (parsed.data) setData(parsed.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to refresh stock.");
    } finally {
      setBusy(false);
    }
  }

  async function triggerReorder(item: StockItem) {
    if (!app) return;
    await app.sendMessage({
      role: "user",
      content: [{
        type: "text",
        text: `Open reorder form for SKU ${item.sku} (${item.productName}, suggested qty ${item.reorderQty})`,
      }],
    });
  }

  return (
    <WidgetFrame
      title="Warehouse Stock Levels"
      orgId={data?.orgId}
      isConnected={isConnected}
      error={error}
      actions={
        <>
          <button
            className="btn-secondary"
            onClick={() => refresh(!lowOnly)}
            disabled={!isConnected || busy}
          >
            {lowOnly ? "Show All SKUs" : "Low Stock Only"}
          </button>
          <button
            className="btn-secondary"
            onClick={() => refresh(lowOnly)}
            disabled={!isConnected || busy}
          >
            Refresh
          </button>
        </>
      }
    >
      {loading && !data ? (
        <WidgetStateBox text="Loading warehouse inventory..." />
      ) : !data ? (
        <WidgetStateBox text="Ask for current stock levels to load the warehouse table." />
      ) : (
        <>
          <div className="kpi-grid">
            <MetricTile label="SKUs Loaded" value={String(data.totalReturned)} />
            <MetricTile
              label="Low-Stock Alerts"
              value={String(data.lowStockCount)}
              tone={data.lowStockCount > 0 ? "negative" : "positive"}
            />
          </div>

          <div style={{ marginBottom: 10 }}>
            <input
              type="text"
              placeholder="Filter SKU, product, supplier, or bin..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          {visibleItems.length === 0 ? (
            <WidgetStateBox text="No inventory items match the current filter." />
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>SKU / Product</th>
                    <th>Bin</th>
                    <th>Supplier</th>
                    <th>On Hand</th>
                    <th>Reorder Pt</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleItems.slice(0, 12).map((item) => (
                    <tr key={item.productId}>
                      <td>
                        <strong>{sanitizeDisplayText(item.sku, 24)}</strong>
                        <div className="meta">{sanitizeDisplayText(item.productName, 48)}</div>
                      </td>
                      <td>{sanitizeDisplayText(item.warehouseLocation, 24)}</td>
                      <td>{sanitizeDisplayText(item.supplierName, 36)}</td>
                      <td style={{ color: item.lowStock ? "var(--danger)" : "var(--ok)", fontWeight: 700 }}>
                        {item.onHandQty} {item.lowStock ? "(Low)" : ""}
                      </td>
                      <td>{item.reorderPoint}</td>
                      <td>
                        <button className="btn-secondary" onClick={() => triggerReorder(item)}>
                          Reorder
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </WidgetFrame>
  );
}

createRoot(document.getElementById("root")!).render(<StockTableWidget />);
