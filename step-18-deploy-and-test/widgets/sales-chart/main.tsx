import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/widget.css";
import {
  extractToolPayload,
  sanitizeDisplayText,
  useMcpWidget,
  type ToolResultLike,
} from "../shared/useMcpWidget";

type GroupBy = "overall" | "month" | "product" | "customer";

interface BreakdownRow {
  month?: string;
  product_id?: string;
  product_name?: string;
  customer_id?: string;
  customer_name?: string;
  orders: string | number;
  units_sold: string | number;
  revenue: string | number;
}

interface SalesSummaryPayload {
  orgId?: string;
  tier?: string;
  groupBy: GroupBy;
  summary?: {
    orders?: string | number;
    units_sold?: string | number;
    revenue?: string | number;
  };
  rows?: BreakdownRow[];
}

function rowLabel(row: BreakdownRow, groupBy: GroupBy): string {
  if (groupBy === "month") return sanitizeDisplayText(row.month || "Unknown month", 64);
  if (groupBy === "product") {
    return sanitizeDisplayText(row.product_name || `Product ${row.product_id ?? ""}`, 120);
  }
  if (groupBy === "customer") {
    return sanitizeDisplayText(row.customer_name || `Customer ${row.customer_id ?? ""}`, 120);
  }
  return "Overall";
}

function SalesChartWidget() {
  const { app, isConnected, loading, data, setData, error, setError } =
    useMcpWidget<SalesSummaryPayload>("StockroomSalesChart");
  const [metric, setMetric] = useState<"revenue" | "units_sold">("revenue");
  const [switching, setSwitching] = useState(false);

  async function switchGroup(nextGroup: GroupBy) {
    if (!app) return;
    setSwitching(true);
    setError(null);
    try {
      const result = await app.callServerTool({
        name: "get_sales_summary",
        arguments: { groupBy: nextGroup, limit: 20 },
      });
      const parsed = extractToolPayload<SalesSummaryPayload>(result as ToolResultLike);
      if (parsed.error) {
        setError(parsed.error);
      } else if (parsed.data) {
        setData(parsed.data);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load summary.");
    } finally {
      setSwitching(false);
    }
  }

  const rows = useMemo(() => {
    if (!data) return [];
    if (data.groupBy === "overall") {
      const summary = data.summary;
      if (!summary) return [];
      return [
        {
          orders: summary.orders ?? 0,
          units_sold: summary.units_sold ?? 0,
          revenue: summary.revenue ?? 0,
        },
      ];
    }
    return data.rows ?? [];
  }, [data]);

  const totals = useMemo(() => {
    if (data?.groupBy === "overall" && data.summary) {
      return {
        orders: Number(data.summary.orders ?? 0),
        units: Number(data.summary.units_sold ?? 0),
        revenue: Number(data.summary.revenue ?? 0),
      };
    }
    return rows.reduce(
      (acc, r) => ({
        orders: acc.orders + Number(r.orders ?? 0),
        units: acc.units + Number(r.units_sold ?? 0),
        revenue: acc.revenue + Number(r.revenue ?? 0),
      }),
      { orders: 0, units: 0, revenue: 0 },
    );
  }, [data, rows]);

  const maxValue = useMemo(() => {
    const vals = rows.map((r) => Number(metric === "revenue" ? r.revenue : r.units_sold) || 0);
    return Math.max(...vals, 1);
  }, [rows, metric]);

  return (
    <div className="wrap">
      <div className="header">
        <div>
          <h1 className="title">Sales Chart</h1>
          <div className="meta">
            {data?.orgId ? `Company ${data.orgId}` : isConnected ? "Connected" : "Connecting..."}
          </div>
        </div>
        {data?.tier && <span className="badge">{data.tier} tier</span>}
      </div>

      {error && <div className="alert alert-error">{error}</div>}

      <div className="controls">
        {(["month", "product", "customer", "overall"] as GroupBy[]).map((g) => (
          <button
            key={g}
            type="button"
            disabled={switching || !app}
            className={data?.groupBy === g ? "active" : ""}
            onClick={() => void switchGroup(g)}
          >
            {g === "overall" ? "Overall" : `By ${g[0].toUpperCase()}${g.slice(1)}`}
          </button>
        ))}
        <button
          type="button"
          onClick={() => setMetric((m) => (m === "revenue" ? "units_sold" : "revenue"))}
        >
          Metric: {metric === "revenue" ? "Revenue" : "Units"}
        </button>
      </div>

      {loading && !data ? (
        <div className="state-box">Loading sales metrics...</div>
      ) : !data || rows.length === 0 ? (
        <div className="state-box">No sales recorded for this view yet.</div>
      ) : (
        <>
          <div className="kpis">
            <div className="kpi">
              <div className="kpi-label">Orders</div>
              <div className="kpi-value">{totals.orders}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Units Sold</div>
              <div className="kpi-value">{totals.units}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Revenue</div>
              <div className="kpi-value">{totals.revenue.toFixed(2)}</div>
            </div>
          </div>

          <div className="card bar-list">
            {rows.map((row, idx) => {
              const value = Number(metric === "revenue" ? row.revenue : row.units_sold) || 0;
              const pct = Math.max(4, Math.round((value / maxValue) * 100));
              const label = rowLabel(row, data.groupBy);
              return (
                <div key={`${label}-${idx}`} className="bar-row">
                  <div className="bar-head">
                    <span>{label}</span>
                    <span>
                      {metric === "revenue" ? value.toFixed(2) : `${value} units`} ({row.orders} orders)
                    </span>
                  </div>
                  <div className="bar-track" role="progressbar" aria-valuenow={value} aria-valuemax={maxValue}>
                    <div className="bar-fill" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <SalesChartWidget />
  </React.StrictMode>,
);
