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

interface KpiDashboardPayload {
  orgId: string;
  tier: string;
  currency: string;
  horizon: "30d" | "quarter" | "ytd" | "all";
  periodLabel: string;
  kpis: {
    orders: number;
    unitsSold: number;
    revenue: number;
    averageOrderValue: number;
    previousRevenue: number;
    revenueDeltaPct: number | null;
    nextQuarterForecast: number;
    salesThreshold: number;
    thresholdAttainmentPct: number;
  };
  leaders: {
    topProduct: { name: string; revenue: number } | null;
    topCustomer: { name: string; revenue: number } | null;
  };
  operations: {
    activeDraft: {
      hasDraft: boolean;
      itemCount: number;
      estimatedTotal: number;
      customerId?: string | null;
    };
    imports: {
      pendingOrProcessing: number;
      completed: number;
      failed: number;
    };
  };
}

function formatMoney(currency: string, amount: number): string {
  const ccy = sanitizeDisplayText(currency || "PKR", 8);
  return `${ccy} ${Number(amount || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function KpiCardWidget() {
  const { app, isConnected, loading, data, setData, error, setError } =
    useMcpWidget<KpiDashboardPayload>("StockroomKpiCard");
  const [busyHorizon, setBusyHorizon] = useState(false);

  async function switchHorizon(nextHorizon: "30d" | "quarter" | "ytd" | "all") {
    if (!app) return;
    setBusyHorizon(true);
    setError(null);
    try {
      const result = await app.callServerTool({
        name: "get_sales_kpis",
        arguments: { horizon: nextHorizon, includeOperations: true },
      });
      const parsed = extractToolPayload<KpiDashboardPayload>(result as ToolResultLike);
      if (parsed.error) {
        setError(parsed.error);
      } else if (parsed.data) {
        setData(parsed.data);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to refresh KPI window.");
    } finally {
      setBusyHorizon(false);
    }
  }

  async function askFollowUp(text: string) {
    if (!app) return;
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
    });
  }

  const delta = data?.kpis.revenueDeltaPct;
  const deltaLabel =
    delta === null || delta === undefined
      ? "No prior period baseline"
      : `${delta >= 0 ? "+" : ""}${delta.toFixed(1)}% vs prior period`;
  const deltaTone =
    delta === null || delta === undefined ? "neutral" : delta >= 0 ? "positive" : "negative";

  const thresholdPct = Math.min(100, Math.max(0, data?.kpis.thresholdAttainmentPct ?? 0));

  return (
    <WidgetFrame
      title="Executive Sales KPIs"
      orgId={data?.orgId}
      tier={data?.tier}
      isConnected={isConnected}
      error={error}
      actions={
        data && (
          <div className="controls">
            {(["30d", "quarter", "ytd", "all"] as const).map((h) => (
              <button
                key={h}
                type="button"
                className={data.horizon === h ? "active" : ""}
                disabled={busyHorizon}
                onClick={() => switchHorizon(h)}
              >
                {h === "30d" ? "30d" : h === "quarter" ? "Quarter" : h === "ytd" ? "YTD" : "All"}
              </button>
            ))}
          </div>
        )
      }
    >
      {loading && !data ? (
        <WidgetStateBox text="Aggregating company KPIs, forecast & live operations..." />
      ) : !data ? (
        <WidgetStateBox text="No KPI snapshot loaded yet." />
      ) : (
        <>
          <div className="meta">
            Window: <strong>{sanitizeDisplayText(data.periodLabel, 64)}</strong>
          </div>

          <div className="kpis">
            <MetricTile
              label="Period Revenue"
              value={formatMoney(data.currency, data.kpis.revenue)}
              sublabel={deltaLabel}
              tone={deltaTone}
            />
            <MetricTile
              label="Orders & Units"
              value={`${data.kpis.orders} orders`}
              sublabel={`${data.kpis.unitsSold} units · AOV ${formatMoney(data.currency, data.kpis.averageOrderValue)}`}
            />
            <MetricTile
              label="Next-Quarter Forecast"
              value={formatMoney(data.currency, data.kpis.nextQuarterForecast)}
              sublabel="90-day run-rate projection"
              tone="positive"
            />
          </div>

          <div className="card">
            <div className="bar-head">
              <span>Target Attainment</span>
              <span>
                {formatMoney(data.currency, data.kpis.revenue)} /{" "}
                {formatMoney(data.currency, data.kpis.salesThreshold)} (
                {data.kpis.thresholdAttainmentPct.toFixed(0)}%)
              </span>
            </div>
            <div className="bar-track" style={{ marginTop: "6px" }}>
              <div className="bar-fill" style={{ width: `${Math.max(thresholdPct, 2)}%` }} />
            </div>
          </div>

          <div className="kpis">
            <div className="card">
              <div className="meta">Top Revenue Drivers</div>
              <div style={{ marginTop: "6px", fontSize: "13px" }}>
                <div>
                  <strong>Product:</strong>{" "}
                  {data.leaders.topProduct
                    ? `${sanitizeDisplayText(data.leaders.topProduct.name, 80)} (${formatMoney(data.currency, data.leaders.topProduct.revenue)})`
                    : "No sales yet"}
                </div>
                <div style={{ marginTop: "4px" }}>
                  <strong>Customer:</strong>{" "}
                  {data.leaders.topCustomer
                    ? `${sanitizeDisplayText(data.leaders.topCustomer.name, 80)} (${formatMoney(data.currency, data.leaders.topCustomer.revenue)})`
                    : "No customers yet"}
                </div>
              </div>
            </div>

            <div className="card">
              <div className="meta">Live Operations (DO Draft & Queue Imports)</div>
              <div style={{ marginTop: "6px", fontSize: "13px" }}>
                <div>
                  <strong>Active Draft Order:</strong>{" "}
                  {data.operations.activeDraft.hasDraft
                    ? `${data.operations.activeDraft.itemCount} item(s) · ${formatMoney(data.currency, data.operations.activeDraft.estimatedTotal)}`
                    : "No active draft"}
                </div>
                <div style={{ marginTop: "4px" }}>
                  <strong>Bulk Imports:</strong>{" "}
                  {`${data.operations.imports.pendingOrProcessing} active · ${data.operations.imports.completed} completed · ${data.operations.imports.failed} failed`}
                </div>
              </div>
            </div>
          </div>

          <div className="controls">
            <button
              type="button"
              onClick={() => askFollowUp("Show monthly revenue trend chart for this period.")}
            >
              Show Monthly Chart
            </button>
            <button
              type="button"
              onClick={() => askFollowUp("Show recent Stockroom orders in the table.")}
            >
              Inspect Orders Table
            </button>
            <button
              type="button"
              onClick={() => askFollowUp("Generate an executive sales report for this year.")}
            >
              Run Sales Report
            </button>
          </div>
        </>
      )}
    </WidgetFrame>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<KpiCardWidget />);
}
