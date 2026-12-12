import React from "react";
import { sanitizeDisplayText } from "./useMcpWidget";

export function WidgetFrame({
  title,
  orgId,
  tier,
  isConnected,
  actions,
  error,
  notice,
  children,
}: {
  title: string;
  orgId?: string;
  tier?: string;
  isConnected: boolean;
  actions?: React.ReactNode;
  error?: string | null;
  notice?: string | null;
  children: React.ReactNode;
}) {
  return (
    <div className="wrap">
      <div className="header">
        <div>
          <h1 className="title">{title}</h1>
          <div className="meta">
            {orgId
              ? `Company ${sanitizeDisplayText(orgId, 48)}`
              : isConnected
                ? "Connected"
                : "Connecting..."}
          </div>
        </div>
        <div className="controls">
          {actions}
          {tier && <span className="badge">{sanitizeDisplayText(tier, 24)} tier</span>}
        </div>
      </div>

      {error && <div className="alert alert-error">{sanitizeDisplayText(error, 300)}</div>}
      {notice && <div className="alert alert-ok">{sanitizeDisplayText(notice, 300)}</div>}

      {children}
    </div>
  );
}

export function MetricTile({
  label,
  value,
  sublabel,
  tone = "neutral",
}: {
  label: string;
  value: string;
  sublabel?: string;
  tone?: "neutral" | "positive" | "negative";
}) {
  const color =
    tone === "positive"
      ? "var(--ok)"
      : tone === "negative"
        ? "var(--danger)"
        : "var(--ink)";

  return (
    <div className="kpi">
      <div className="meta">{sanitizeDisplayText(label, 60)}</div>
      <div className="kpi-value" style={{ color }}>
        {sanitizeDisplayText(value, 60)}
      </div>
      {sublabel && <div className="meta">{sanitizeDisplayText(sublabel, 90)}</div>}
    </div>
  );
}

export function WidgetStateBox({ text }: { text: string }) {
  return <div className="state-box">{sanitizeDisplayText(text, 200)}</div>;
}
