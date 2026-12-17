/**
 * Required client configuration. There is NO default WebSocket URL in code:
 * deployments must set NEXT_PUBLIC_WS_URL explicitly (see .env.example).
 * Accessing the URL without it fails fast with an actionable error instead
 * of silently targeting localhost.
 */
export function getWsUrl(): string {
  const url = process.env.NEXT_PUBLIC_WS_URL;
  if (!url) {
    throw new Error(
      "NEXT_PUBLIC_WS_URL is required but not set. Set it in apps/web/.env.local or the deployment environment (see .env.example).",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`NEXT_PUBLIC_WS_URL is not a valid URL: ${url}`);
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(`NEXT_PUBLIC_WS_URL must use ws:// or wss://, got: ${url}`);
  }
  return url;
}

export function getServerBaseUrl(): string {
  return getWsUrl().replace(/^ws(s?):/, "http$1:").replace(/\/ws$/, "");
}

/** sessionStorage key used to hand a resumed conversation to the home page. */
export const PENDING_RESUME_STORAGE_KEY = "voice-assistant.pending-resume";
