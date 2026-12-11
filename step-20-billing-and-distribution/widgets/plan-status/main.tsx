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

interface PlanStatusPayload {
  orgId: string;
  planId: "free" | "pro" | "team";
  displayName: string;
  status: "active" | "past_due" | "canceled";
  monthlyPriceCents?: number;
  usedThisMonth: number;
  monthlyCallLimit: number;
  remainingThisMonth: number;
  maxReportYears: number;
  periodKey: string;
  isAdmin: boolean;
  listingMode?: "default" | "chatgpt_listing";
}

function PlanStatusWidget() {
  const { app, isConnected, loading, data, setData, error, setError } =
    useMcpWidget<PlanStatusPayload>("StockroomPlanStatus");
  const [upgrading, setUpgrading] = useState<"pro" | "team" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null);

  async function refreshPlan() {
    if (!app) return;
    setError(null);
    try {
      const res = await app.callServerTool({ name: "get_my_plan", arguments: {} });
      const parsed = extractToolPayload<PlanStatusPayload>(res as ToolResultLike);
      if (parsed.error) setError(parsed.error);
      else if (parsed.data) setData(parsed.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to refresh plan.");
    }
  }

  async function openExternalUpgrade(targetPlan: "pro" | "team") {
    if (!app) return;
    setUpgrading(targetPlan);
    setError(null);
    setNotice(null);
    setFallbackUrl(null);
    try {
      const res = await app.callServerTool({
        name: "upgrade_plan",
        arguments: { target_plan: targetPlan },
      });
      const parsed = extractToolPayload<{ checkoutUrl?: string; displayName?: string }>(
        res as ToolResultLike,
      );
      if (parsed.error) {
        setError(parsed.error);
        return;
      }
      const url = parsed.data?.checkoutUrl;
      if (!url) {
        setError("Checkout URL was not returned by server.");
        return;
      }
      setFallbackUrl(url);
      if (typeof app.openLink === "function") {
        const opened = await app.openLink({ url });
        if (opened?.isError) {
          setNotice("Click the external checkout link below to open Stripe Checkout outside chat.");
        } else {
          setNotice("External checkout opened in your browser. Return and refresh after completion.");
        }
      } else {
        setNotice("Open the external checkout link below in your browser.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create checkout link.");
    } finally {
      setUpgrading(null);
    }
  }

  const pct = data && data.monthlyCallLimit > 0
    ? Math.min(100, Math.round((data.usedThisMonth / data.monthlyCallLimit) * 100))
    : 0;
  const isListingMode = data?.listingMode === "chatgpt_listing";
  const quotaTone =
    !data ? "neutral" : data.remainingThisMonth <= 1 ? "negative" : "positive";

  return (
    <WidgetFrame
      title="Company Plan & Quota"
      orgId={data?.orgId}
      tier={data?.planId}
      isConnected={isConnected}
      error={error}
      notice={notice}
      actions={
        <button className="btn-secondary" onClick={refreshPlan} disabled={!isConnected}>
          Refresh
        </button>
      }
    >
      {loading && !data ? (
        <WidgetStateBox text="Loading company plan and usage meter..." />
      ) : !data ? (
        <WidgetStateBox text="Ask for your plan status to view monthly quota and limits." />
      ) : (
        <>
          <div className="kpi-grid">
            <MetricTile
              label="Current Plan"
              value={sanitizeDisplayText(data.displayName, 40)}
              sublabel={`Status: ${sanitizeDisplayText(data.status, 20)}`}
            />
            <MetricTile
              label={`Usage (${sanitizeDisplayText(data.periodKey, 16)})`}
              value={`${data.usedThisMonth} / ${data.monthlyCallLimit}`}
              sublabel={`${pct}% used`}
              tone={quotaTone}
            />
            <MetricTile
              label="Remaining Calls"
              value={String(data.remainingThisMonth)}
              sublabel={`Max report span: ${data.maxReportYears} yr`}
              tone={quotaTone}
            />
          </div>

          <div className="meter-track" aria-label="Monthly quota utilization">
            <div className="meter-fill" style={{ width: `${pct}%` }} />
          </div>

          {!isListingMode && (
            <div className="controls" style={{ marginTop: 12 }}>
              {data.isAdmin ? (
                <>
                  {data.planId !== "pro" && (
                    <button
                      onClick={() => openExternalUpgrade("pro")}
                      disabled={!isConnected || upgrading !== null}
                    >
                      {upgrading === "pro" ? "Opening Checkout..." : "Upgrade to Pro (Browser)"}
                    </button>
                  )}
                  {data.planId !== "team" && (
                    <button
                      className="btn-secondary"
                      onClick={() => openExternalUpgrade("team")}
                      disabled={!isConnected || upgrading !== null}
                    >
                      {upgrading === "team" ? "Opening Checkout..." : "Upgrade to Team (Browser)"}
                    </button>
                  )}
                </>
              ) : (
                <div className="meta">
                  Contact a company admin or owner to upgrade your workspace plan.
                </div>
              )}
            </div>
          )}

          {fallbackUrl && !isListingMode && (
            <div className="alert" style={{ marginTop: 10 }}>
              <div className="meta" style={{ wordBreak: "break-all" }}>
                External checkout URL: {sanitizeDisplayText(fallbackUrl, 240)}
              </div>
            </div>
          )}
        </>
      )}
    </WidgetFrame>
  );
}

createRoot(document.getElementById("root")!).render(<PlanStatusWidget />);
