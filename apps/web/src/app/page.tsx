"use client";

import { useState, type FormEvent } from "react";
import { useMic } from "@/hooks/useMic";
import { TranscriptView } from "@/components/TranscriptView";
import { AudioVisualizer } from "@/components/AudioVisualizer";

export default function Home() {
  const {
    isListening,
    isConnecting,
    isTextSending,
    assistantState,
    transcripts,
    metrics,
    error,
    start,
    stop,
    interrupt,
    sendText,
  } = useMic();
  const [textInput, setTextInput] = useState("");

  const isAssistantActive =
    isListening || assistantState === "thinking" || assistantState === "speaking";

  const handleTextSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = textInput.trim();
    if (!trimmed || isTextSending) return;
    setTextInput("");
    void sendText(trimmed);
  };

  return (
    <main className="h-screen max-h-screen bg-[#09090b] text-zinc-100 flex flex-col items-center p-3 sm:p-5 lg:p-6 font-sans overflow-hidden">
      {/* ── Top Bar / Header ────────────────────────────────────────────── */}
      <header className="w-full max-w-6xl flex items-center justify-between py-2.5 px-5 rounded-2xl bg-zinc-900/60 border border-zinc-800/80 backdrop-blur-md mb-4 shrink-0">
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
            <span className="text-[11px] font-mono font-medium tracking-wide px-2.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/40 shadow-sm">
              Real-Time
            </span>
          </div>
        </div>

        {/* Telemetry Chips & Quick End Button */}
        <div className="flex items-center gap-3">
          {metrics && (
            <div className="hidden sm:flex items-center gap-3 text-xs font-mono text-zinc-400 px-3 py-1 rounded-lg bg-zinc-800/40 border border-zinc-800">
              <span>
                TTFA:{" "}
                <strong className="text-emerald-400 font-semibold">
                  {metrics.ttfaMs ? `${metrics.ttfaMs}ms` : "—"}
                </strong>
              </span>
              <span className="text-zinc-600">|</span>
              <span>
                TTFT:{" "}
                <strong className="text-zinc-200">
                  {metrics.llmFirstTokenMs ? `${metrics.llmFirstTokenMs}ms` : "—"}
                </strong>
              </span>
            </div>
          )}

          {isListening && (
            <button
              onClick={stop}
              className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-300 text-xs font-mono transition-colors active:scale-95 cursor-pointer"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-rose-400" />
              <span>Stop Mic</span>
            </button>
          )}
        </div>
      </header>

      {/* ── Main 2-Column Grid (Locked to screen height, no page scroll) ──── */}
      <div className="w-full max-w-6xl flex-1 grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch min-h-0 overflow-hidden">
        {/* ── LEFT COLUMN: Session Controller & Start/End Buttons (5 cols) ── */}
        <section className="lg:col-span-5 flex flex-col justify-center items-center p-6 sm:p-8 rounded-2xl bg-zinc-900/40 border border-zinc-800/80 backdrop-blur-md relative text-center h-full">
          {/* Active Status Badge */}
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
                  ? "● Listening"
                  : assistantState === "thinking"
                  ? "✦ Thinking"
                  : "⚡ Speaking"}
              </span>
            </div>
          )}

          {/* Centered Waveform Area */}
          <div className="w-full max-w-sm flex flex-col items-center justify-center my-2">
            <AudioVisualizer state={assistantState} isActive={isAssistantActive} />
            <div className="min-h-[22px] text-xs font-mono text-center text-zinc-400 mt-2">
              {isConnecting || isTextSending ? (
                <span className="text-zinc-400 animate-pulse">Connecting to voice assistant...</span>
              ) : !isAssistantActive ? (
                transcripts.length > 0
                  ? "Chat active — enable mic to speak too"
                  : "Tap below to speak, or type on the right"
              ) : assistantState === "listening" ? (
                "Listening... speak or type anytime"
              ) : assistantState === "thinking" ? (
                "Thinking & running tools..."
              ) : (
                "Speaking... tap Interrupt anytime"
              )}
            </div>
          </div>

          {/* Action Buttons */}
          <div className="w-full max-w-xs flex flex-col items-center gap-3 mt-4">
            {assistantState === "speaking" && (
              <button
                onClick={interrupt}
                className="w-full py-3 px-5 rounded-xl bg-rose-600/25 hover:bg-rose-600/35 text-rose-300 border border-rose-500/50 font-mono text-xs uppercase tracking-wider font-semibold transition-all active:scale-[0.98] cursor-pointer flex items-center justify-center gap-2 shadow-lg"
              >
                <span>⚡ Tap to Interrupt (Barge-In)</span>
              </button>
            )}

            {!isListening ? (
              <button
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
                    <svg className="animate-spin -ml-1 mr-1.5 h-4 w-4 text-zinc-300" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path>
                    </svg>
                    <span>Connecting...</span>
                  </>
                ) : (
                  <span>{transcripts.length > 0 ? "Enable Microphone" : "Start Voice + Chat"}</span>
                )}
              </button>
            ) : (
              <button
                onClick={stop}
                className="w-full py-3 px-5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 text-xs font-mono transition-all active:scale-[0.98] cursor-pointer flex items-center justify-center gap-2"
              >
                <span className="w-2 h-2 rounded-full bg-rose-500" />
                <span>Turn Off Mic</span>
              </button>
            )}

            {error && (
              <div className="w-full p-2.5 rounded-lg bg-rose-950/40 border border-rose-900 text-rose-300 text-xs font-mono text-center">
                {error}
              </div>
            )}
          </div>
        </section>

        {/* ── RIGHT COLUMN: Transcript (Independent smooth scroll) ──────── */}
        <section className="lg:col-span-7 flex flex-col rounded-2xl bg-zinc-900/40 border border-zinc-800/80 backdrop-blur-md overflow-hidden min-h-0 h-full">
          {/* Transcript Header */}
          <div className="flex items-center justify-between px-5 py-3 border-b border-zinc-800 bg-zinc-900/70 text-xs font-mono text-zinc-400 shrink-0">
            <div className="flex items-center gap-2">
              <span className="text-zinc-500 font-bold">●</span>
              <span className="text-zinc-200 font-medium tracking-wide">
                Dialogue Stream
              </span>
            </div>

            {transcripts.length > 0 && (
              <button
                onClick={() => window.location.reload()}
                className="text-zinc-400 hover:text-zinc-200 transition-colors text-xs px-2 py-1 rounded hover:bg-zinc-800/60"
              >
                Clear History
              </button>
            )}
          </div>

          {/* Scrollable Conversation Content */}
          <div className="flex-1 overflow-y-auto p-4 sm:p-5">
            <TranscriptView
              transcripts={transcripts}
              onPromptClick={(prompt) => {
                if (!isTextSending) void sendText(prompt);
              }}
            />
          </div>

          {/* Text Prompt Input (voice reply even without mic) */}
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
