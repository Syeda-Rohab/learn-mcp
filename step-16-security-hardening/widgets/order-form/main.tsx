import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/widget.css";
import {
  extractToolPayload,
  sanitizeDisplayText,
  useMcpWidget,
  type ToolResultLike,
} from "../shared/useMcpWidget";

interface CustomerOption {
  customer_id: string;
  customer_name: string;
}

interface ProductOption {
  product_id: string;
  sku: string | null;
  product_name: string;
  current_price: string;
}

interface OrderFormPayload {
  orgId?: string;
  tier?: string;
  currency?: string;
  customers: CustomerOption[];
  products: ProductOption[];
}

interface CreatedOrderResult {
  order_id: string;
  customer_id: string;
  product_id: string;
  quantity: number;
  unit_price: string;
}

function OrderFormWidget() {
  const { app, isConnected, loading, data, error, setError } =
    useMcpWidget<OrderFormPayload>("StockroomOrderForm");

  const [customerId, setCustomerId] = useState("");
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [createdOrder, setCreatedOrder] = useState<CreatedOrderResult | null>(null);

  useEffect(() => {
    if (data?.customers?.length && !customerId) {
      setCustomerId(String(data.customers[0].customer_id));
    }
    if (data?.products?.length && !productId) {
      setProductId(String(data.products[0].product_id));
    }
  }, [data, customerId, productId]);

  const selectedProduct = useMemo(
    () => data?.products.find((p) => String(p.product_id) === productId),
    [data, productId],
  );

  const lineTotal = useMemo(() => {
    const unit = Number(selectedProduct?.current_price ?? 0);
    return (unit * (Number.isFinite(quantity) ? quantity : 0)).toFixed(2);
  }, [selectedProduct, quantity]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!app || !customerId || !productId) return;

    setSubmitting(true);
    setError(null);
    setCreatedOrder(null);
    try {
      const result = await app.callServerTool({
        name: "create_order",
        arguments: {
          customer_id: customerId,
          product_id: productId,
          quantity: Number(quantity),
        },
      });
      const parsed = extractToolPayload<CreatedOrderResult>(result as ToolResultLike);
      if (parsed.error) {
        setError(parsed.error);
      } else if (parsed.data?.order_id) {
        setCreatedOrder(parsed.data);
        await app.updateModelContext({
          content: [
            {
              type: "text",
              text: `Order ${parsed.data.order_id} was submitted from the OrderForm widget for quantity ${parsed.data.quantity}.`,
            },
          ],
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit order.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="wrap">
      <div className="header">
        <div>
          <h1 className="title">Create Order</h1>
          <div className="meta">
            {data?.orgId ? `Company ${data.orgId}` : isConnected ? "Connected" : "Connecting..."}
          </div>
        </div>
        {data?.tier && <span className="badge">{data.tier} tier</span>}
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {createdOrder && (
        <div className="alert alert-ok">
          Order created: <strong>{createdOrder.order_id}</strong> (qty {createdOrder.quantity} at{" "}
          {createdOrder.unit_price} {data?.currency ?? ""}).
        </div>
      )}

      {loading && !data ? (
        <div className="state-box">Loading company customers and catalog...</div>
      ) : !data || data.customers.length === 0 || data.products.length === 0 ? (
        <div className="state-box">
          This company needs at least one customer and one product before creating an order.
        </div>
      ) : (
        <form className="card" onSubmit={(e) => void handleSubmit(e)}>
          <div className="wrap" style={{ padding: 0 }}>
            <div className="field">
              <label htmlFor="customer">Customer</label>
              <select
                id="customer"
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
                required
              >
                {data.customers.map((c) => (
                  <option key={c.customer_id} value={String(c.customer_id)}>
                    {sanitizeDisplayText(c.customer_name, 120)} (ID {c.customer_id})
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label htmlFor="product">Product</label>
              <select
                id="product"
                value={productId}
                onChange={(e) => setProductId(e.target.value)}
                required
              >
                {data.products.map((p) => (
                  <option key={p.product_id} value={String(p.product_id)}>
                    {p.sku ? `${sanitizeDisplayText(p.sku, 40)} · ` : ""}
                    {sanitizeDisplayText(p.product_name, 120)} ({p.current_price} {data.currency ?? ""})
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label htmlFor="quantity">Quantity</label>
              <input
                id="quantity"
                type="number"
                min={1}
                max={10000}
                value={quantity}
                onChange={(e) => setQuantity(Math.max(1, Number(e.target.value) || 1))}
                required
              />
            </div>

            <div className="header">
              <span className="meta">
                Estimated total: <strong>{lineTotal} {data.currency ?? ""}</strong>
              </span>
              <button type="submit" className="primary" disabled={submitting || !app}>
                {submitting ? "Creating order..." : "Submit Order"}
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <OrderFormWidget />
  </React.StrictMode>,
);
