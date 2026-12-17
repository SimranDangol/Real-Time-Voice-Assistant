import { z } from "zod";

/**
 * WebSocket Protocol, Error Codes & REST DTOs for Real-Time Voice Assistant.
 * Single source of truth shared between @voice-assistant/server and @voice-assistant/web.
 */

// ── Assistant & Connection State ──────────────────────────────────────────────

export const AssistantStateSchema = z.enum(["idle", "listening", "thinking", "speaking"]);
export type AssistantState = z.infer<typeof AssistantStateSchema>;

export const TtsProviderNameSchema = z.enum(["cartesia", "elevenlabs", "browser"]);
export type TtsProviderName = z.infer<typeof TtsProviderNameSchema>;

// ── Strict Error Codes ────────────────────────────────────────────────────────

export const ErrorCodeSchema = z.enum([
  "invalid_message",
  "unauthorized",
  "rate_limit_exceeded",
  "asr_misconfigured",
  "asr_error",
  "asr_timeout",
  "llm_unavailable",
  "llm_error",
  "llm_timeout",
  "tts_error",
  "tts_timeout",
  "tool_error",
  "session_timeout",
  "internal_error",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

// ── Client -> Server Message Schemas ──────────────────────────────────────────

export const StartMessageSchema = z.object({
  type: z.literal("start"),
  sessionId: z.string().uuid(),
  token: z.string().optional(),
  // When set, the server seeds conversation history from this persisted
  // session (dashboard "Continue conversation"). Must match the JWT-bound
  // session id or the server ignores it.
  resumeSessionId: z.string().uuid().optional(),
});

export const StopMessageSchema = z.object({
  type: z.literal("stop"),
});

export const PingMessageSchema = z.object({
  type: z.literal("ping"),
});

export const TextMessageSchema = z.object({
  type: z.literal("user.text"),
  text: z.string().trim().min(1).max(2000),
});

export const ClientMessageSchema = z.discriminatedUnion("type", [
  StartMessageSchema,
  StopMessageSchema,
  PingMessageSchema,
  TextMessageSchema,
]);

export type ClientMessage = z.infer<typeof ClientMessageSchema>;

export function parseClientMessage(
  raw: string
): { success: true; data: ClientMessage } | { success: false } {
  try {
    const parsed = ClientMessageSchema.safeParse(JSON.parse(raw));
    return parsed.success ? { success: true, data: parsed.data } : { success: false };
  } catch {
    return { success: false };
  }
}

// ── Server -> Client Message Schemas ──────────────────────────────────────────

export const ServerMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("transcript.partial"), text: z.string() }),
  z.object({ type: z.literal("transcript.final"), text: z.string() }),
  z.object({ type: z.literal("assistant.partial"), text: z.string() }),
  z.object({ type: z.literal("assistant.final"), text: z.string() }),
  z.object({
    type: z.literal("assistant.sentence"),
    turnId: z.string(),
    sentenceIndex: z.number().int().nonnegative(),
    text: z.string(),
    isLast: z.boolean(),
    audio: z.enum(["pcm", "browser"]),
    provider: TtsProviderNameSchema.optional(),
  }),
  z.object({
    type: z.literal("assistant.tool"),
    turnId: z.string(),
    tool: z.string(),
    args: z.record(z.string(), z.unknown()),
    result: z.string(),
  }),
  z.object({
    type: z.literal("metrics"),
    turnId: z.string(),
    ttfaMs: z.number().nullable(),
    llmFirstTokenMs: z.number().nullable(),
    sentence1Ms: z.number().nullable(),
    totalLlmMs: z.number().nullable().optional(),
  }),
  z.object({
    type: z.literal("audio.turn"),
    turnId: z.string(),
    provider: z.enum(["cartesia", "elevenlabs"]).optional(),
  }),
  z.object({ type: z.literal("interrupted"), turnId: z.string() }),
  z.object({ type: z.literal("state"), state: AssistantStateSchema }),
  z.object({ type: z.literal("pong") }),
  z.object({
    type: z.literal("error"),
    code: ErrorCodeSchema,
    retryable: z.boolean(),
    message: z.string().optional(),
  }),
]);

export type ServerMessage = z.infer<typeof ServerMessageSchema>;

export function parseServerMessage(
  raw: string
): { success: true; data: ServerMessage } | { success: false } {
  try {
    const parsed = ServerMessageSchema.safeParse(JSON.parse(raw));
    return parsed.success ? { success: true, data: parsed.data } : { success: false };
  } catch {
    return { success: false };
  }
}

// ── Per-Turn Metric Definitions ───────────────────────────────────────────────

export interface TurnLatencyMetrics {
  turnId: string;
  eosMs: number;
  llmFirstTokenMs: number | null;
  sentence1Ms: number | null;
  ttfaMs: number | null;
  totalLlmMs: number | null;
  interrupted?: boolean;
}

// ── REST API DTOs ─────────────────────────────────────────────────────────────

export interface ApiErrorResponse {
  ok: false;
  error: {
    code: ErrorCode | "not_found" | "bad_request";
    message: string;
  };
}

export interface TurnMetricDto {
  id: string;
  turnId: string;
  ttfaMs: number | null;
  llmFirstTokenMs: number | null;
  sentence1Ms: number | null;
  totalLlmMs: number | null;
  interrupted: boolean;
  createdAt: string;
}

export interface TranscriptDto {
  id: string;
  turnId: string;
  role: string;
  content: string;
  interrupted: boolean;
  createdAt: string;
}

export interface SessionSummaryDto {
  id: string;
  /** First user message of the session, used as the dashboard title. */
  title: string | null;
  /** Short excerpt of the first user message for list previews. */
  preview: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  turnCount: number;
  interruptedCount: number;
  avgTtfaMs: number | null;
}

/** One persisted turn's latency, used for dashboard charts. */
export interface LatencyPointDto {
  turnId: string;
  createdAt: string;
  ttfaMs: number | null;
  llmFirstTokenMs: number | null;
  sentence1Ms: number | null;
}

export interface SessionDetailDto extends SessionSummaryDto {
  transcripts: TranscriptDto[];
  metrics: TurnMetricDto[];
}

export interface TelemetrySummaryDto {
  totalSessions: number;
  totalTurns: number;
  interruptedTurns: number;
  p50TtfaMs: number | null;
  p95TtfaMs: number | null;
  avgTtftMs: number | null;
}

export interface ReminderDto {
  id: string;
  task: string;
  dueText: string | null;
  completed: boolean;
  createdAt: string;
}

export interface UserDto {
  id: string;
  email: string;
  name: string | null;
}

export interface AuthResponse {
  ok: true;
  user: UserDto;
}
