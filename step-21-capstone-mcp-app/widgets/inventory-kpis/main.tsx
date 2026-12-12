import React from "react";
import { createRoot } from "react-dom/client";
import "../shared/widget.css";
import { sanitizeDisplayText, useMcpWidget } from "../shared/useMcpWidget";
import { MetricTile, WidgetFrame, WidgetStateBox } from "../shared/WidgetPrimitives";

interface InventoryKpisPayload {
  orgId: string;
  currency: string;
  kpis: {
    skuCount: number;
    totalUnitsOnHand: number;
    totalStockValue: number;
    lowStockCount: number;
    openPoCount: number;
    pendingApprovalCount: number;
    openPoValue: number;
  };
  topSuppliers: Array<{
    supplierName: string;
    skuCount: number;
    stockValue: number;
  }>;
  activeDraft: {
    hasDraft: boolean;
    supplierName: string | null;
    itemCount: number;
  };
}

function InventoryKpisWidget() {
  const { app, isConnected, loading, data, error } =
    useMcpWidget<InventoryKpisPayload>("StockroomInventoryKpis");

  async function askFollowUp(text: string) {
    if (!app) return;
    await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
  }

  return (
    <WidgetFrame
      title="Warehouse Inventory KPIs"
      orgId={data?.orgId}
      isConnected={isConnected}
      error={error}
      actions={
        <>
          <button
            className="btn-secondary"
            onClick={() => askFollowUp("Show low-stock SKUs in StockTable")}
            disabled={!isConnected}
          >
            Low Stock
          </button>
          <button
            className="btn-secondary"
            onClick={() => askFollowUp("Open the reorder form")}
            disabled={!isConnected}
          >
            New PO
          </button>
        </>
      }
    >
      {loading && !data ? (
        <WidgetStateBox text="Aggregating inventory KPIs..." />
      ) : !data ? (
        <WidgetStateBox text="Ask for inventory KPIs to view stock valuation and alerts." />
      ) : (
        <>
          <div className="kpi-grid">
            <MetricTile
              label="Total Stock Value"
              value={`${sanitizeDisplayText(data.currency, 8)} ${data.kpis.totalStockValue.toLocaleString(undefined, { minimumFractionDigits: 2 })}`}
              sublabel={`${data.kpis.skuCount} SKUs / ${data.kpis.totalUnitsOnHand} units`}
              tone="positive"
            />
            <MetricTile
              label="Low-Stock Alerts"
              value={String(data.kpis.lowStockCount)}
              sublabel="At or below reorder point"
              tone={data.kpis.lowStockCount > 0 ? "negative" : "positive"}
            />
            <MetricTile
              label="Open PO Pipeline"
              value={`${data.kpis.openPoCount} POs`}
              sublabel={`${data.currency} ${data.kpis.openPoValue.toFixed(0)} (${data.kpis.pendingApprovalCount} awaiting approval)`}
            />
            <MetricTile
              label="Active PO Draft (DO)"
              value={data.activeDraft.hasDraft ? `${data.activeDraft.itemCount} item(s)` : "Empty"}
              sublabel={data.activeDraft.supplierName ? sanitizeDisplayText(data.activeDraft.supplierName, 36) : "Per-user durable draft"}
            />
          </div>

          {data.topSuppliers.length > 0 && (
            <div className="table-wrap" style={{ marginTop: 10 }}>
              <table>
                <thead>
                  <tr>
                    <th>Supplier</th>
                    <th>SKUs</th>
                    <th>On-Hand Value</th>
                  </tr>
                </thead>
                <tbody>
                  {data.topSuppliers.map((s) => (
                    <tr key={s.supplierName}>
                      <td><strong>{sanitizeDisplayText(s.supplierName, 40)}</strong></td>
                      <td>{s.skuCount}</td>
                      <td>{sanitizeDisplayText(data.currency, 8)} {s.stockValue.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>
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

createRoot(document.getElementById("root")!).render(<InventoryKpisWidget />);
