import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/widget.css";
import {
  extractToolPayload,
  sanitizeDisplayText,
  useMcpWidget,
  type ToolResultLike,
} from "../shared/useMcpWidget";

interface ReportSummary {
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  byMonth?: Array<{ month: string; orders: number; units: number; revenue: number }>;
  byProduct?: Array<{ productName: string; units: number; revenue: number }>;
  byCustomer?: Array<{ customerName: string; orders: number; revenue: number }>;
}

interface InputRequestInfo {
  kind?: string;
  message?: string;
  startYear?: number;
  endYear?: number;
}

interface TaskObject {
  taskId: string;
  status: "working" | "input_required" | "completed" | "failed" | "cancelled";
  statusMessage?: string;
  pollInterval?: number;
  createdAt?: string;
  lastUpdatedAt?: string;
}

interface TaskStatusPayload {
  task?: TaskObject;
  reportId: string;
  runId?: string;
  orgId?: string;
  tier?: string;
  year?: number;
  startYear?: number;
  endYear?: number;
  status: string;
  currentStep?: string;
  progressPercent?: number;
  statusMessage?: string;
  inputRequest?: InputRequestInfo | null;
  totalOrders?: number;
  totalUnits?: number;
  totalRevenue?: number;
  summary?: ReportSummary | null;
  cancellationReason?: string | null;
  refusalReason?: string | null;
  errorReason?: string | null;
  nextStep?: string;
}

function currency(n: number | undefined): string {
  return `$${Number(n ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function TaskStatusWidget() {
  const { app, isConnected, loading, data, setData, error, setError } =
    useMcpWidget<TaskStatusPayload>("StockroomTaskStatus");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const taskId = data?.task?.taskId ?? data?.reportId ?? "";
  const effectiveStatus = data?.task?.status ?? (
    data?.status === "published"
      ? "completed"
      : data?.status === "cancelled"
        ? "cancelled"
        : data?.status === "input_required" || data?.status === "awaiting_approval"
          ? "input_required"
          : data?.status === "failed" || data?.status === "refused"
            ? "failed"
            : "working"
  );

  const progress = useMemo(() => {
    if (typeof data?.progressPercent === "number") {
      return Math.max(0, Math.min(100, data.progressPercent));
    }
    if (effectiveStatus === "completed" || effectiveStatus === "cancelled" || effectiveStatus === "failed") {
      return 100;
    }
    if (data?.status === "awaiting_approval") return 80;
    if (data?.status === "input_required") return 15;
    return 10;
  }, [data, effectiveStatus]);

  async function runWidgetTool(
    label: string,
    toolName: string,
    args: Record<string, unknown>,
  ) {
    if (!app || !taskId) return;
    setBusyAction(label);
    setError(null);
    setNotice(null);
    try {
      const result = await app.callServerTool({ name: toolName, arguments: args });
      const parsed = extractToolPayload<TaskStatusPayload>(result as ToolResultLike);
      if (parsed.error) {
        setError(parsed.error);
      } else if (parsed.data) {
        setData(parsed.data);
        if (parsed.data.statusMessage) {
          setNotice(parsed.data.statusMessage);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed during ${label}.`);
    } finally {
      setBusyAction(null);
    }
  }

  const startYear = data?.startYear ?? data?.year;
  const endYear = data?.endYear ?? startYear;
  const periodLabel =
    startYear && endYear && endYear > startYear
      ? `${startYear}-${endYear}`
      : startYear
        ? String(startYear)
        : "Sales Report";

  return (
    <div className="wrap">
      <div className="header">
        <div>
          <h1 className="title">Report Task Status · {periodLabel}</h1>
          <div className="meta">
            {taskId ? `Task ${taskId}` : isConnected ? "Connected" : "Connecting..."}
          </div>
        </div>
        <span className="badge">{effectiveStatus.replace("_", " ")}</span>
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {notice && !error && <div className="alert alert-ok">{notice}</div>}

      {loading && !data ? (
        <div className="state-box">Loading report task progress...</div>
      ) : !data ? (
        <div className="state-box">No active report task selected yet.</div>
      ) : (
        <>
          <div className="card">
            <div className="bar-head">
              <strong>Stage: {data.currentStep ?? data.status}</strong>
              <span>{progress}%</span>
            </div>
            <div className="bar-track" style={{ marginTop: 8 }}>
              <div className="bar-fill" style={{ width: `${progress}%` }} />
            </div>
            <div className="meta" style={{ marginTop: 8 }}>
              {sanitizeDisplayText(
                data.statusMessage ?? data.task?.statusMessage ?? data.nextStep ?? "Processing...",
                260,
              )}
            </div>
          </div>

          {data.status === "input_required" && (
            <div className="card">
              <strong>Confirmation Required</strong>
              <p className="meta" style={{ marginTop: 6 }}>
                {sanitizeDisplayText(
                  data.inputRequest?.message ??
                    `Confirm scanning multi-year sales data for ${periodLabel}.`,
                  260,
                )}
              </p>
              <div className="controls">
                <button
                  type="button"
                  className="primary"
                  disabled={busyAction !== null}
                  onClick={() =>
                    runWidgetTool("confirm", "respond_report_task", {
                      task_id: taskId,
                      action: "accept",
                      confirm: true,
                    })
                  }
                >
                  {busyAction === "confirm" ? "Confirming..." : "Confirm & Continue"}
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    runWidgetTool("decline", "respond_report_task", {
                      task_id: taskId,
                      action: "decline",
                      confirm: false,
                    })
                  }
                >
                  Decline
                </button>
              </div>
            </div>
          )}

          {data.status === "awaiting_approval" && (
            <div className="card">
              <strong>Awaiting Admin Approval</strong>
              <p className="meta" style={{ marginTop: 6 }}>
                Draft compiled. Only an admin or owner in this company can publish it.
              </p>
              <div className="controls">
                <button
                  type="button"
                  className="primary"
                  disabled={busyAction !== null}
                  onClick={() =>
                    runWidgetTool("approve", "approve_report", {
                      report_id: taskId,
                    })
                  }
                >
                  {busyAction === "approve" ? "Approving..." : "Approve & Publish"}
                </button>
              </div>
            </div>
          )}

          {data.cancellationReason && (
            <div className="alert alert-error">Cancelled: {data.cancellationReason}</div>
          )}
          {data.refusalReason && (
            <div className="alert alert-error">Refused: {data.refusalReason}</div>
          )}
          {data.errorReason && (
            <div className="alert alert-error">Failed: {data.errorReason}</div>
          )}

          {data.summary && (
            <div className="kpis">
              <div className="kpi">
                <div className="kpi-label">Orders</div>
                <div className="kpi-value">{data.summary.totalOrders}</div>
              </div>
              <div className="kpi">
                <div className="kpi-label">Units</div>
                <div className="kpi-value">{data.summary.totalUnits}</div>
              </div>
              <div className="kpi">
                <div className="kpi-label">Revenue</div>
                <div className="kpi-value">{currency(data.summary.totalRevenue)}</div>
              </div>
            </div>
          )}

          {data.summary?.byProduct && data.summary.byProduct.length > 0 && (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Top Product</th>
                    <th className="num">Units</th>
                    <th className="num">Revenue</th>
                  </tr>
                </thead>
                <tbody>
                  {data.summary.byProduct.slice(0, 6).map((item) => (
                    <tr key={item.productName}>
                      <td>{item.productName}</td>
                      <td className="num">{item.units}</td>
                      <td className="num">{currency(item.revenue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="controls">
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                runWidgetTool("refresh", "get_report_status", {
                  report_id: taskId,
                })
              }
            >
              {busyAction === "refresh" ? "Refreshing..." : "Refresh Status"}
            </button>
            {effectiveStatus !== "completed" &&
              effectiveStatus !== "cancelled" &&
              effectiveStatus !== "failed" && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    runWidgetTool("cancel", "cancel_report_task", {
                      task_id: taskId,
                    })
                  }
                >
                  {busyAction === "cancel" ? "Cancelling..." : "Cancel Task"}
                </button>
              )}
          </div>
        </>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatusWidget />);
