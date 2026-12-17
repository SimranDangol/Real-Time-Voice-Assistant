import type { ErrorCode, ServerMessage } from "@voice-assistant/shared";

export interface AppErrorOptions {
  code: ErrorCode;
  message: string;
  retryable?: boolean;
  statusCode?: number;
  component?: string;
  cause?: unknown;
}

/**
 * Typed domain error carrying a strict WebSocket ErrorCode, HTTP status,
 * retryability hint, and component tag for telemetry.
 */
export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly retryable: boolean;
  public readonly statusCode: number;
  public readonly component: string;

  constructor(options: AppErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AppError";
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.statusCode = options.statusCode ?? 500;
    this.component = options.component ?? "server";
  }
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "AbortError";
}

/**
 * Normalize an unknown thrown value into a typed AppError without leaking
 * sensitive upstream secrets or raw stack traces.
 */
export function toAppError(
  err: unknown,
  fallback: Partial<AppErrorOptions> = {}
): AppError {
  if (err instanceof AppError) return err;

  const rawMessage = err instanceof Error ? err.message : String(err ?? "Unknown error");
  const lower = rawMessage.toLowerCase();

  let code: ErrorCode = fallback.code ?? "internal_error";
  let retryable = fallback.retryable ?? false;
  let statusCode = fallback.statusCode ?? 500;

  if (lower.includes("timed out") || lower.includes("timeout")) {
    if (code === "asr_error") code = "asr_timeout";
    else if (code === "llm_error" || code === "llm_unavailable") code = "llm_timeout";
    else if (code === "tts_error") code = "tts_timeout";
    retryable = true;
    statusCode = 504;
  } else if (lower.includes("(429)") || lower.includes("rate limit")) {
    retryable = true;
    statusCode = 429;
  } else if (lower.includes("(500)") || lower.includes("(502)") || lower.includes("(503)") || lower.includes("(504)")) {
    retryable = true;
    statusCode = 502;
  }

  return new AppError({
    code,
    message: fallback.message ?? safeClientMessage(code),
    retryable,
    statusCode,
    component: fallback.component ?? "server",
    cause: err,
  });
}

export function safeClientMessage(code: ErrorCode): string {
  switch (code) {
    case "invalid_message":
      return "Malformed client message.";
    case "unauthorized":
      return "Authentication failed or session token expired.";
    case "rate_limit_exceeded":
      return "Too many requests from this IP. Please wait a moment.";
    case "asr_misconfigured":
      return "Speech recognition is not configured on the server.";
    case "asr_timeout":
      return "Speech recognition timed out. Please try again.";
    case "asr_error":
      return "Speech recognition stream encountered an error.";
    case "llm_timeout":
      return "Assistant response timed out. Please try again.";
    case "llm_unavailable":
      return "Language model provider is temporarily unavailable.";
    case "llm_error":
      return "Failed to generate a response. Please try again.";
    case "tts_timeout":
      return "Voice synthesis timed out; switching fallback if available.";
    case "tts_error":
      return "Voice synthesis encountered an error.";
    case "tool_error":
      return "A voice tool failed to execute.";
    case "session_timeout":
      return "Max session duration reached.";
    case "internal_error":
    default:
      return "An unexpected server error occurred.";
  }
}

export function toClientErrorMessage(
  err: unknown,
  fallback: Partial<AppErrorOptions> = {}
): Extract<ServerMessage, { type: "error" }> {
  const appErr = toAppError(err, fallback);
  return {
    type: "error",
    code: appErr.code,
    retryable: appErr.retryable,
    message: appErr.message,
  };
}
