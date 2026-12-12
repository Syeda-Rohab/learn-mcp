import { useEffect, useState } from "react";
import {
  useApp,
  useDocumentTheme,
  useHostStyleVariables,
  type App,
} from "@modelcontextprotocol/ext-apps/react";

export interface ToolResultLike {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text?: string }>;
}

/**
 * Strips ASCII control characters and clamps untrusted strings before React JSX rendering.
 */
export function sanitizeDisplayText(value: unknown, maxLen = 200): string {
  const str = String(value ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .trim();
  return str.length > maxLen ? `${str.slice(0, maxLen)}…` : str;
}

export function extractToolPayload<T>(result: ToolResultLike | null | undefined): {
  data: T | null;
  error: string | null;
} {
  if (!result) {
    return { data: null, error: null };
  }

  const textBlock = result.content?.find((item) => item.type === "text" && typeof item.text === "string")?.text;

  if (result.isError) {
    return {
      data: null,
      error: textBlock || "Tool call returned an error.",
    };
  }

  if (result.structuredContent && typeof result.structuredContent === "object") {
    return { data: result.structuredContent as T, error: null };
  }

  if (textBlock) {
    try {
      return { data: JSON.parse(textBlock) as T, error: null };
    } catch {
      return { data: null, error: textBlock };
    }
  }

  return { data: null, error: null };
}

export function useMcpWidget<T>(widgetName: string): {
  app: App | null;
  isConnected: boolean;
  loading: boolean;
  data: T | null;
  setData: (next: T | null) => void;
  error: string | null;
  setError: (err: string | null) => void;
  theme: "light" | "dark";
} {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);

  const { app, isConnected, error: connectError } = useApp({
    appInfo: { name: widgetName, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (instance) => {
      instance.ontoolinputpartial = () => {
        setLoading(true);
        setError(null);
      };
      instance.ontoolinput = () => {
        setLoading(true);
      };
      instance.ontoolresult = (result) => {
        const parsed = extractToolPayload<T>(result as ToolResultLike);
        setLoading(false);
        if (parsed.error) {
          setError(parsed.error);
        } else if (parsed.data) {
          setError(null);
          setData(parsed.data);
        }
      };
      instance.ontoolcancelled = (params) => {
        setLoading(false);
        setError(params?.reason ? `Cancelled: ${params.reason}` : "Tool call was cancelled.");
      };
      instance.onerror = (err) => {
        setLoading(false);
        setError(err instanceof Error ? err.message : "Host communication error.");
      };
    },
  });

  useHostStyleVariables(app, app?.getHostContext());
  const theme = useDocumentTheme();

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  useEffect(() => {
    if (connectError) {
      setLoading(false);
      setError(connectError.message);
    }
  }, [connectError]);

  return {
    app,
    isConnected,
    loading,
    data,
    setData,
    error,
    setError,
    theme,
  };
}
