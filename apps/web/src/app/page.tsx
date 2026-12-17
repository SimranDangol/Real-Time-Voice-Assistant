"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { ReminderDto } from "@voice-assistant/shared";
import { useMic } from "@/hooks/useMic";
import { getServerBaseUrl } from "@/lib/env";
import { consumePendingResume } from "@/lib/resume";
import { apiFetch } from "@/lib/api";
import { TranscriptView } from "@/components/TranscriptView";
import { AudioVisualizer } from "@/components/AudioVisualizer";

export default function Home() {
  const router = useRouter();
  const [userLabel, setUserLabel] = useState<string | null>(null);
  useEffect(() => {
    void (async () => {
      const res = await apiFetch("/api/auth/me");
      if (!res.ok) { router.replace("/login"); return; }
      const data = (await res.json()) as { user?: { email?: string; name?: string | null } };
      setUserLabel(data.user?.name || data.user?.email || null);
    })();
  }, [router]);
  const {
    isListening,
    isConnecting,
    isTextSending,
    connectionStatus,
    assistantState,
    transcripts,
    metrics,
    activeTtsProvider,
    errorInfo,
    micLevel,
    toolEventVersion,
    start,
    stop,
    interrupt,
    sendText,
    resetSession,
    queueResume,
    retryConnect,
    headphonesMode,
    setHeadphonesMode,
  } = useMic();

  const [textInput, setTextInput] = useState("");
  const [reminders, setReminders] = useState<ReminderDto[]>([]);

  const isAssistantActive =
    isListening || assistantState === "thinking" || assistantState === "speaking";

  const fetchReminders = useCallback(async () => {
    try {
      const res = await apiFetch("/api/reminders");
      if (!res.ok) return;
      const json = (await res.json()) as { reminders?: ReminderDto[] };
      if (json.reminders) setReminders(json.reminders);
    } catch {
      /* backend may still be starting */
    }
  }, []);

  useEffect(() => {
    void fetchReminders();
  }, [fetchReminders, toolEventVersion]);

  // Dashboard "Continue conversation" hands off a past session via
  // sessionStorage: render it and bind the next connection to it so the
  // assistant resumes with context.
  useEffect(() => {
    const pending = consumePendingResume();
    if (pending) {
      queueResume(
        pending.sessionId,
        pending.transcripts.map((t) => ({
          id: t.id,
          role: t.role,
          text: t.text,
          isFinal: true,
          interrupted: t.interrupted,
        })),
      );
    }
  }, [queueResume]);

  const handleCompleteReminder = async (id: string) => {
    setReminders((prev) => prev.filter((r) => r.id !== id));
    try {
      await apiFetch(`/api/reminders/${encodeURIComponent(id)}/complete`, {
        method: "PATCH",
      });
    } catch {
      void fetchReminders();
    }
  };

  const handleTextSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = textInput.trim();
    if (!trimmed || isTextSending) return;
    setTextInput("");
    void sendText(trimmed);
  };

  const connectionLabel =
    connectionStatus === "connected"
      ? "Connected"
      : connectionStatus === "waking_server"
        ? "Waking Server..."
        : connectionStatus === "reconnecting"
          ? "Reconnecting..."
          : connectionStatus === "connecting"
            ? "Connecting..."
            : connectionStatus === "error"
              ? "Offline"
              : "Ready";

  const connectionStyle =
    connectionStatus === "connected"
      ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/40"
      : connectionStatus === "waking_server" ||
          connectionStatus === "reconnecting" ||
          connectionStatus === "connecting"
        ? "bg-amber-500/15 text-amber-300 border-amber-500/40"
        : connectionStatus === "error"
          ? "bg-rose-500/15 text-rose-300 border-rose-500/40"
          : "bg-zinc-800/70 text-zinc-300 border-zinc-700";

  return (
    <main className="min-h-screen lg:h-screen lg:max-h-screen bg-[#09090b] text-zinc-100 flex flex-col items-center p-3 sm:p-5 lg:p-6 font-sans lg:overflow-hidden">
      {/* â”€â”€ Top Bar / Header â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */}
      <header className="w-full max-w-6xl flex flex-wrap items-center justify-between py-2.5 px-4 sm:px-5 rounded-2xl bg-zinc-900/60 border border-zinc-800/80 backdrop-blur-md mb-4 shrink-0 gap-3">
        <div className="flex items-center gap-3">
          <div
            className={`w-2.5 h-2.5 rounded-full ${
              isAssistantActive
                ? assistantState === "listening"
                  ? "bg-emerald-400 animate-ping"
                  : assistantState === "thinking"
                    ? "bg-blue-400 animate-pulse"
                    : "bg-purple-400 animate-pulse"
                : isConnecting || isTextSending
                  ? "bg-amber-400 animate-pulse"
                  : "bg-emerald-500"
            }`}
          />
          <div className="flex items-center gap-2">
            <span className="font-semibold text-sm sm:text-base tracking-tight text-zinc-100">
              Voice Assistant
            </span>
            <span
              className={`text-[11px] font-mono font-medium tracking-wide px-2.5 py-0.5 rounded-full border shadow-sm ${connectionStyle}`}
            >
              {connectionLabel}
            </span>
            {activeTtsProvider && (
              <span className="hidden md:inline-flex text-[11px] font-mono px-2.5 py-0.5 rounded-full bg-zinc-800/70 text-zinc-300 border border-zinc-700">
                TTS: {activeTtsProvider}
              </span>
            )}
          </div>
        </div>

        {/* Telemetry Chips, History Drawer & Quick Stop */}
        <div className="flex items-center gap-2.5">
          {metrics && (
            <div className="hidden sm:flex items-center gap-2.5 text-xs font-mono text-zinc-400 px-3 py-1 rounded-lg bg-zinc-800/40 border border-zinc-800">
              <span>
                TTFA:{" "}
                <strong className="text-emerald-400 font-semibold">
                  {metrics.ttfaMs ? `${metrics.ttfaMs}ms` : "â€”"}
                </strong>
              </span>
              <span className="text-zinc-600">|</span>
              <span>
                TTFT:{" "}
                <strong className="text-zinc-200">
                  {metrics.llmFirstTokenMs ? `${metrics.llmFirstTokenMs}ms` : "â€”"}
                </strong>
              </span>
              <span className="hidden lg:inline text-zinc-600">|</span>
              <span className="hidden lg:inline">
                S1:{" "}
                <strong className="text-zinc-200">
                  {metrics.sentence1Ms ? `${metrics.sentence1Ms}ms` : "â€”"}
                </strong>
              </span>
            </div>
          )}

          <Link
            href="/history"
            className="px-3 py-1 rounded-lg bg-zinc-800/70 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 text-xs font-mono transition-colors cursor-pointer"
          >
            Previous sessions
          </Link>
          <button
            type="button"
            onClick={() => { void apiFetch("/api/auth/logout", { method: "POST" }).then(() => router.replace("/login")); }}
            className="px-3 py-1 rounded-lg bg-zinc-800/70 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 text-xs font-mono transition-colors cursor-pointer"
          >
            Sign out
          </button>

          {isListening && (
            <button
              type="button"
              onClick={stop}
              className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-300 text-xs font-mono transition-colors active:scale-95 cursor-pointer"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-rose-400" />
              <span>Stop Mic</span>
            </button>
          )}
        </div>
      </header>

      {/* â”€â”€ Main 2-Column Grid â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */}
      <div className="w-full max-w-6xl flex-1 grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch min-h-0 lg:overflow-hidden">
        {/* â”€â”€ LEFT COLUMN: Session Controller â”€â”€ */}
        <section className="lg:col-span-5 flex flex-col justify-center items-center p-5 sm:p-8 rounded-2xl bg-zinc-900/40 border border-zinc-800/80 backdrop-blur-md relative text-center lg:h-full lg:overflow-y-auto">
          {isAssistantActive && (
            <div className="absolute top-4 right-4">
              <span
                className={`text-[11px] font-mono px-3 py-1 rounded-full border shadow-sm ${
                  assistantState === "listening"
                    ? "bg-emerald-950/70 text-emerald-400 border-emerald-500/40"
                    : assistantState === "thinking"
                      ? "bg-blue-950/70 text-blue-400 border-blue-500/40"
                      : "bg-purple-950/70 text-purple-400 border-purple-500/40"
                }`}
              >
                {assistantState === "listening"
                  ? "â— Listening"
                  : assistantState === "thinking"
                    ? "âœ¦ Thinking"
                    : "âš¡ Speaking"}
              </span>
            </div>
          )}

          {/* Centered Waveform Area */}
          <div className="w-full max-w-sm flex flex-col items-center justify-center my-2">
            <AudioVisualizer
              state={assistantState}
              isActive={isAssistantActive}
              micLevel={micLevel}
            />
            <div className="min-h-[22px] text-xs font-mono text-center text-zinc-400 mt-2">
              {connectionStatus === "waking_server" ? (
                <span className="text-amber-300 animate-pulse">
                  Waking backend server (free tier cold start)...
                </span>
              ) : isConnecting || isTextSending ? (
                <span className="text-zinc-400 animate-pulse">
                  Connecting to voice assistant...
                </span>
              ) : !isAssistantActive ? (
                transcripts.length > 0
                  ? "Chat active â€” enable mic to speak too"
                  : "Tap below to speak, or type on the right"
              ) : assistantState === "listening" ? (
                "Listening... speak or type anytime"
              ) : assistantState === "thinking" ? (
                "Thinking & running tools..."
              ) : headphonesMode ? (
                "Speaking... speak anytime to barge in"
              ) : (
                "Speaking... tap Interrupt anytime"
              )}
            </div>
          </div>

          {/* Action Buttons */}
          <div className="w-full max-w-xs flex flex-col items-center gap-3 mt-4">
            {assistantState === "speaking" && (
              <button
                type="button"
                onClick={interrupt}
                className="w-full py-3 px-5 rounded-xl bg-rose-600/25 hover:bg-rose-600/35 text-rose-300 border border-rose-500/50 font-mono text-xs uppercase tracking-wider font-semibold transition-all active:scale-[0.98] cursor-pointer flex items-center justify-center gap-2 shadow-lg"
              >
                <span>âš¡ Tap to Interrupt (Barge-In)</span>
              </button>
            )}

            {!isListening ? (
              <button
                type="button"
                onClick={start}
                disabled={isConnecting}
                className={`w-full py-3.5 px-6 rounded-xl font-semibold text-sm tracking-wide transition-all active:scale-[0.98] flex items-center justify-center gap-2.5 border ${
                  isConnecting
                    ? "bg-zinc-800 text-zinc-300 border-zinc-700 cursor-wait shadow-inner"
                    : "bg-gradient-to-b from-white to-zinc-200 hover:from-white hover:to-zinc-100 text-zinc-950 border-white/60 shadow-[0_2px_14px_rgba(255,255,255,0.12),inset_0_1px_0_rgba(255,255,255,0.8)] cursor-pointer"
                }`}
              >
                {isConnecting ? (
                  <>
                    <svg
                      className="animate-spin -ml-1 mr-1.5 h-4 w-4 text-zinc-300"
                      fill="none"
                      viewBox="0 0 24 24"
                    >
                      <circle
                        className="opacity-25"
                        cx="12"
                        cy="12"
                        r="10"
                        stroke="currentColor"
                        strokeWidth="4"
                      />
                      <path
                        className="opacity-75"
                        fill="currentColor"
                        d="M4 12a8 8 0 018-8v8H4z"
                      />
                    </svg>
                    <span>Connecting...</span>
                  </>
                ) : (
                  <span>
                    {transcripts.length > 0 ? "Enable Microphone" : "Start Voice + Chat"}
                  </span>
                )}
              </button>
            ) : (
              <button
                type="button"
                onClick={stop}
                className="w-full py-3 px-5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 text-xs font-mono transition-all active:scale-[0.98] cursor-pointer flex items-center justify-center gap-2"
              >
                <span className="w-2 h-2 rounded-full bg-rose-500" />
                <span>Turn Off Mic</span>
              </button>
            )}

            {/* Headphones Mode Toggle */}
            <label className="w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-zinc-900/70 border border-zinc-800 text-left cursor-pointer">
              <div>
                <div className="text-xs font-medium text-zinc-200">
                  Headphones Mode
                </div>
                <div className="text-[10px] font-mono text-zinc-400">
                  {headphonesMode
                    ? "Hands-free voice barge-in enabled"
                    : "Speaker mode: mutes mic during playback"}
                </div>
              </div>
              <input
                type="checkbox"
                checked={headphonesMode}
                onChange={(e) => setHeadphonesMode(e.target.checked)}
                className="accent-emerald-500 h-4 w-4 cursor-pointer"
              />
            </label>

            {errorInfo && (
              <div className="w-full p-2.5 rounded-lg bg-rose-950/40 border border-rose-900 text-rose-300 text-xs font-mono text-center space-y-2">
                <div>{errorInfo.message}</div>
                {errorInfo.retryable && (
                  <button
                    type="button"
                    onClick={() => void retryConnect()}
                    className="px-3 py-1 rounded bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-200 text-[11px] cursor-pointer"
                  >
                    Retry Connection
                  </button>
                )}
              </div>
            )}

            {/* Active Reminders Widget */}
            {reminders.length > 0 && (
              <div className="w-full p-3 rounded-xl bg-zinc-900/60 border border-zinc-800 text-left space-y-1.5">
                <div className="text-[10px] font-mono uppercase tracking-wider text-emerald-400">
                  Saved Reminders ({reminders.length})
                </div>
                {reminders.slice(0, 3).map((r) => (
                  <div
                    key={r.id}
                    className="flex items-center justify-between gap-2 text-xs text-zinc-300"
                  >
                    <span className="truncate">
                      â€¢ {r.task}
                      {r.dueText ? ` (${r.dueText})` : ""}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCompleteReminder(r.id)}
                      className="text-[10px] font-mono text-zinc-400 hover:text-emerald-400 shrink-0 cursor-pointer"
                    >
                      Done
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* â”€â”€ RIGHT COLUMN: Transcript â”€â”€ */}
        <section className="lg:col-span-7 flex flex-col rounded-2xl bg-zinc-900/40 border border-zinc-800/80 backdrop-blur-md overflow-hidden min-h-[320px] lg:min-h-0 lg:h-full">
          <div className="flex items-center justify-between px-5 py-3 border-b border-zinc-800 bg-zinc-900/70 text-xs font-mono text-zinc-400 shrink-0">
            <div className="flex items-center gap-2">
              <span className="text-zinc-500 font-bold">â—</span>
              <span className="text-zinc-200 font-medium tracking-wide">
                Dialogue Stream
              </span>
            </div>

            {transcripts.length > 0 && (
              <button
                type="button"
                onClick={resetSession}
                className="text-zinc-400 hover:text-zinc-200 transition-colors text-xs px-2 py-1 rounded hover:bg-zinc-800/60 cursor-pointer"
              >
                Clear Session
              </button>
            )}
          </div>

          <div className="flex-1 overflow-y-auto p-4 sm:p-5">
            <TranscriptView
              transcripts={transcripts}
              onPromptClick={(prompt) => {
                if (!isTextSending) void sendText(prompt);
              }}
            />
          </div>

          <form
            onSubmit={handleTextSubmit}
            className="flex items-center gap-2.5 px-4 py-3 border-t border-zinc-800 bg-zinc-900/70 shrink-0"
          >
            <input
              type="text"
              value={textInput}
              onChange={(e) => setTextInput(e.target.value)}
              placeholder="Type a message to hear a spoken reply..."
              maxLength={2000}
              disabled={isTextSending}
              className="flex-1 bg-zinc-950/70 border border-zinc-800 focus:border-emerald-500/60 focus:outline-none rounded-xl px-3.5 py-2 text-xs sm:text-sm text-zinc-100 placeholder:text-zinc-500 disabled:opacity-60"
            />
            <button
              type="submit"
              disabled={!textInput.trim() || isTextSending}
              className="px-4 py-2 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 disabled:opacity-40 disabled:cursor-not-allowed text-emerald-300 border border-emerald-500/40 text-xs font-mono font-semibold transition-colors cursor-pointer shrink-0"
            >
              {isTextSending ? "Sending..." : "Send"}
            </button>
          </form>
        </section>
      </div>

    </main>
  );
}



