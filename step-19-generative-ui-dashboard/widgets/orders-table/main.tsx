import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/widget.css";
import {
  extractToolPayload,
  sanitizeDisplayText,
  useMcpWidget,
  type ToolResultLike,
} from "../shared/useMcpWidget";
import { WidgetFrame, WidgetStateBox } from "../shared/WidgetPrimitives";

interface OrderRow {
  order_id: string;
  order_date: string;
  customer_name: string | null;
  total: string;
}

interface ListOrdersPayload {
  orgId?: string;
  tier?: string;
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
  orders: OrderRow[];
}

function OrdersTableWidget() {
  const { app, isConnected, loading, data, setData, error, setError } =
    useMcpWidget<ListOrdersPayload>("StockroomOrdersTable");
  const [filterText, setFilterText] = useState("");
  const [busyPage, setBusyPage] = useState(false);

  const visibleOrders = useMemo(() => {
    const rows = data?.orders ?? [];
    const q = filterText.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (o) =>
        o.order_id.toLowerCase().includes(q) ||
        (o.customer_name ?? "").toLowerCase().includes(q) ||
        o.order_date.toLowerCase().includes(q),
    );
  }, [data, filterText]);

  async function loadNextPage() {
    if (!app || !data?.nextCursor) return;
    setBusyPage(true);
    setError(null);
    try {
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: { cursor: data.nextCursor, limit: data.limit || 20 },
      });
      const parsed = extractToolPayload<ListOrdersPayload>(result as ToolResultLike);
      if (parsed.error) {
        setError(parsed.error);
      } else if (parsed.data) {
        setData({
          ...parsed.data,
          orders: [...data.orders, ...parsed.data.orders],
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load next page.");
    } finally {
      setBusyPage(false);
    }
  }

  async function askFollowUp(orderId: string) {
    if (!app) return;
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: `Summarize details and customer history for order ${orderId}.` }],
    });
  }

  const totalRevenue = useMemo(
    () => visibleOrders.reduce((sum, row) => sum + Number(row.total || 0), 0),
    [visibleOrders],
  );

  return (
    <WidgetFrame
      title="Orders Table"
      orgId={data?.orgId}
      tier={data?.tier}
      isConnected={isConnected}
      error={error}
    >
      {loading && !data ? (
        <WidgetStateBox text="Loading company orders..." />
      ) : !data || data.orders.length === 0 ? (
        <WidgetStateBox text="No orders found for this company yet." />
      ) : (
        <>
          <div className="controls">
            <input
              type="text"
              placeholder="Filter visible orders by customer, date, or ID..."
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
            />
            <span className="meta">
              {visibleOrders.length} shown · {totalRevenue.toFixed(2)} total
            </span>
          </div>

          {visibleOrders.length === 0 ? (
            <div className="state-box">No loaded orders match "{filterText}".</div>
          ) : (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Order ID</th>
                    <th>Date</th>
                    <th>Customer</th>
                    <th className="num">Total</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {visibleOrders.map((row) => (
                    <tr key={row.order_id}>
                      <td>{sanitizeDisplayText(row.order_id, 64)}</td>
                      <td>{sanitizeDisplayText(row.order_date, 32)}</td>
                      <td>{sanitizeDisplayText(row.customer_name ?? "Unknown", 120)}</td>
                      <td className="num">{Number(row.total || 0).toFixed(2)}</td>
                      <td className="num">
                        <button type="button" onClick={() => void askFollowUp(row.order_id)}>
                          Ask
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {data.hasMore && data.nextCursor && (
            <div className="controls">
              <button
                type="button"
                className="primary"
                disabled={busyPage}
                onClick={() => void loadNextPage()}
              >
                {busyPage ? "Loading more..." : "Load More Orders"}
              </button>
            </div>
          )}
        </>
      )}
    </WidgetFrame>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <OrdersTableWidget />
  </React.StrictMode>,
);
