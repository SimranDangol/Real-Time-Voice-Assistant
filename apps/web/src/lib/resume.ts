import { PENDING_RESUME_STORAGE_KEY } from "./env";

export interface StoredTranscript {
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  interrupted: boolean;
}

export interface PendingResume {
  sessionId: string;
  transcripts: StoredTranscript[];
}

/**
 * Dashboard passes the conversation to continue via sessionStorage (same
 * tab navigation to "/"). The home page consumes it once: transcripts are
 * rendered immediately and the session id is bound into the next WebSocket
 * token + start message so the server seeds LLM history from that record.
 */
export function savePendingResume(sessionId: string, transcripts: StoredTranscript[]): void {
  const payload: PendingResume = { sessionId, transcripts };
  window.sessionStorage.setItem(PENDING_RESUME_STORAGE_KEY, JSON.stringify(payload));
}

function isStoredTranscript(value: unknown): value is StoredTranscript {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    (v.role === "user" || v.role === "assistant" || v.role === "tool") &&
    typeof v.text === "string" &&
    typeof v.interrupted === "boolean"
  );
}

export function consumePendingResume(): PendingResume | null {
  let raw: string | null;
  try {
    raw = window.sessionStorage.getItem(PENDING_RESUME_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;

  // Consume exactly once, even if the payload turns out to be invalid.
  try {
    window.sessionStorage.removeItem(PENDING_RESUME_STORAGE_KEY);
  } catch {
    /* ignore storage failures */
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.sessionId !== "string" || !Array.isArray(parsed.transcripts)) {
      return null;
    }
    return {
      sessionId: parsed.sessionId,
      transcripts: parsed.transcripts.filter(isStoredTranscript),
    };
  } catch {
    return null;
  }
}
