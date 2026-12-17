"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type {
  SessionDetailDto,
  SessionSummaryDto,
  TelemetrySummaryDto,
} from "@voice-assistant/shared";
import { apiFetch } from "@/lib/api";
import { savePendingResume, type StoredTranscript } from "@/lib/resume";
import { TranscriptView, type TranscriptEntry } from "@/components/TranscriptView";

const PAGE_SIZE = 20;
const SEARCH_DEBOUNCE_MS = 300;

function detailToMarkdown(detail: SessionDetailDto): string {
  const lines: string[] = [
    `# Conversation ${detail.id}`,
    "",
    `Started: ${new Date(detail.startedAt).toLocaleString()}`,
    `Turns: ${detail.turnCount} • Interrupted: ${detail.interruptedCount} • Avg TTFA: ${
      detail.avgTtfaMs ? `${detail.avgTtfaMs}ms` : "—"
    }`,
    "",
    "## Transcript",
    "",
  ];
  for (const t of detail.transcripts) {
    const who = t.role === "user" ? "You" : t.role === "assistant" ? "Assistant" : "Tool";
    lines.push(`**${who}**${t.interrupted ? " (interrupted)" : ""}: ${t.content}`);
    lines.push("");
  }
  return lines.join("\n");
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-white/10 bg-black px-4 py-3">
      <div className="text-[11px] text-zinc-500">{label}</div>
      <div className="mt-1 text-lg font-semibold text-white">{value}</div>
    </div>
  );
}

export function HistoryClient() {
  const router = useRouter();
  const [summary, setSummary] = useState<TelemetrySummaryDto | null>(null);
  const [sessions, setSessions] = useState<SessionSummaryDto[]>([]);
  const [selected, setSelected] = useState<SessionDetailDto | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [page, setPage] = useState(0);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showMetrics, setShowMetrics] = useState(false);

  const loadSummary = useCallback(async () => {
    try {
      const res = await apiFetch(`/api/telemetry/summary`);
      if (res.status === 401) {
        router.replace("/login");
        return;
      }
      if (!res.ok) throw new Error("Failed to load summary.");
      const json = (await res.json()) as { summary?: TelemetrySummaryDto };
      setSummary(json.summary ?? null);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load summary.");
    }
  }, [router]);

  const loadSessions = useCallback(
    async (offset: number, query: string) => {
      setLoadingList(true);
      try {
        const qs = query ? `&q=${encodeURIComponent(query)}` : "";
        const res = await apiFetch(`/api/sessions?limit=${PAGE_SIZE}&offset=${offset}${qs}`);
        if (res.status === 401) {
          router.replace("/login");
          return;
        }
        if (!res.ok) throw new Error("Failed to load conversations.");
        const json = (await res.json()) as { sessions?: SessionSummaryDto[] };
        setSessions(json.sessions ?? []);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not load conversations.");
      } finally {
        setLoadingList(false);
      }
    },
    [router],
  );

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
      setPage(0);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    void loadSessions(page * PAGE_SIZE, debouncedQuery);
  }, [loadSessions, page, debouncedQuery]);

  const openSession = useCallback(
    async (id: string) => {
      setLoadingDetail(true);
      setConfirmingDeleteId(null);
      setCopied(false);
      setShowMetrics(false);
      try {
        const res = await apiFetch(`/api/sessions/${encodeURIComponent(id)}`);
        if (res.status === 401) {
          router.replace("/login");
          return;
        }
        if (!res.ok) throw new Error("Failed to load conversation.");
        const json = (await res.json()) as { session?: SessionDetailDto };
        setSelected(json.session ?? null);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not load conversation.");
      } finally {
        setLoadingDetail(false);
      }
    },
    [router],
  );

  const refreshAll = useCallback(() => {
    void loadSummary();
    void loadSessions(page * PAGE_SIZE, debouncedQuery);
    if (selected) void openSession(selected.id);
  }, [loadSummary, loadSessions, page, debouncedQuery, selected, openSession]);

  const handleDelete = useCallback(
    async (id: string) => {
      try {
        const res = await apiFetch(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
        if (res.status === 401) {
          router.replace("/login");
          return;
        }
        if (!res.ok) throw new Error("Failed to delete conversation.");
        if (selected?.id === id) setSelected(null);
        setConfirmingDeleteId(null);
        void loadSummary();
        void loadSessions(page * PAGE_SIZE, debouncedQuery);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not delete conversation.");
      }
    },
    [router, selected, loadSummary, loadSessions, page, debouncedQuery],
  );

  const handleContinue = useCallback(() => {
    if (!selected) return;
    const transcripts: StoredTranscript[] = selected.transcripts.map((t) => ({
      id: t.id,
      role: t.role === "user" || t.role === "assistant" || t.role === "tool" ? t.role : "assistant",
      text: t.content,
      interrupted: t.interrupted,
    }));
    savePendingResume(selected.id, transcripts);
    router.push("/");
  }, [selected, router]);

  const handleCopy = useCallback(async () => {
    if (!selected) return;
    try {
      await navigator.clipboard.writeText(detailToMarkdown(selected));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Clipboard copy failed in this browser.");
    }
  }, [selected]);

  const handleExport = useCallback(() => {
    if (!selected) return;
    const blob = new Blob([detailToMarkdown(selected)], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `conversation-${selected.id.slice(0, 8)}.md`;
    anchor.click();
    URL.revokeObjectURL(url);
  }, [selected]);

  const transcriptEntries: TranscriptEntry[] = selected
    ? selected.transcripts.map((t) => ({
        id: t.id,
        role: t.role === "user" || t.role === "assistant" || t.role === "tool" ? t.role : "assistant",
        text: t.content,
        isFinal: true,
        interrupted: t.interrupted,
      }))
    : [];

  return (
    <main className="min-h-screen bg-black text-white">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 p-4 sm:p-6">
        <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-black px-4 py-3">
          <div className="flex items-center gap-4">
            <Link href="/" className="text-sm text-zinc-300 hover:text-white">
              ← Back
            </Link>
            <h1 className="text-xl font-semibold tracking-tight text-white">Conversation Dashboard</h1>
          </div>
          <button
            type="button"
            onClick={refreshAll}
            className="rounded-full bg-white px-4 py-2 text-sm font-medium text-black hover:bg-zinc-200 cursor-pointer"
          >
            Refresh
          </button>
        </header>

        {error && (
          <div className="rounded-xl border border-rose-900/70 bg-rose-950/30 px-4 py-3 text-sm text-rose-200">
            {error}
          </div>
        )}

        {summary && (
          <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="Sessions" value={String(summary.totalSessions)} />
            <Stat label="p50 TTFA" value={summary.p50TtfaMs ? `${summary.p50TtfaMs}ms` : "—"} />
            <Stat label="p95 TTFA" value={summary.p95TtfaMs ? `${summary.p95TtfaMs}ms` : "—"} />
            <Stat label="Barge-ins" value={String(summary.interruptedTurns)} />
          </section>
        )}

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          <section className="lg:col-span-5 flex flex-col gap-3">
            <input
              type="search"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search conversations..."
              className="w-full rounded-full border border-white/15 bg-black px-4 py-2.5 text-sm text-white placeholder:text-zinc-500 focus:border-white/40 focus:outline-none"
              aria-label="Search conversations"
            />

            <div className="flex items-center justify-between text-xs text-zinc-500">
              <span>{debouncedQuery ? `Results for “${debouncedQuery}”` : "Recent conversations"}</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page === 0 || loadingList}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="rounded-full border border-white/20 px-3 py-1 disabled:opacity-40 cursor-pointer hover:bg-white/10"
                >
                  Prev
                </button>
                <span>Page {page + 1}</span>
                <button
                  type="button"
                  disabled={sessions.length < PAGE_SIZE || loadingList}
                  onClick={() => setPage((p) => p + 1)}
                  className="rounded-full border border-white/20 px-3 py-1 disabled:opacity-40 cursor-pointer hover:bg-white/10"
                >
                  Next
                </button>
              </div>
            </div>

            {loadingList ? (
              <div className="rounded-xl border border-white/10 bg-black px-4 py-10 text-center text-sm text-zinc-400">
                Loading conversations...
              </div>
            ) : sessions.length === 0 ? (
              <div className="rounded-xl border border-white/10 bg-black px-4 py-10 text-center">
                <p className="text-sm text-zinc-200">
                  {debouncedQuery ? "No conversations match your search." : "No conversations yet."}
                </p>
                <p className="mt-2 text-sm text-zinc-500">
                  {debouncedQuery ? "Try a different keyword." : "Start a chat and it will show up here."}
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {sessions.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => void openSession(s.id)}
                    className={`w-full rounded-xl border px-4 py-3 text-left transition-colors cursor-pointer ${
                      selected?.id === s.id
                        ? "border-white/40 bg-white/5"
                        : "border-white/10 bg-black hover:bg-white/5 hover:border-white/20"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-white">
                          {s.title ?? "Untitled conversation"}
                        </div>
                        {s.preview && s.preview !== s.title && (
                          <div className="mt-1 truncate text-xs text-zinc-500">{s.preview}</div>
                        )}
                      </div>
                      <div className="shrink-0 text-[11px] text-zinc-500">
                        {new Date(s.startedAt).toLocaleDateString()}
                      </div>
                    </div>
                    <div className="mt-2 text-[11px] text-zinc-500">
                      {s.turnCount} turn{s.turnCount === 1 ? "" : "s"}
                      {s.avgTtfaMs ? ` · ${s.avgTtfaMs}ms avg TTFA` : ""}
                      {s.durationMs ? ` · ${Math.round(s.durationMs / 1000)}s` : ""}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </section>

          <section className="lg:col-span-7 rounded-2xl border border-white/10 bg-black min-h-[320px]">
            {loadingDetail ? (
              <div className="px-5 py-12 text-center text-sm text-zinc-400">Loading conversation...</div>
            ) : !selected ? (
              <div className="px-5 py-12 text-center">
                <p className="text-sm text-zinc-200">Select a conversation</p>
                <p className="mt-2 text-sm text-zinc-500">Pick one from the list to view it.</p>
              </div>
            ) : (
              <div className="flex flex-col">
                <div className="border-b border-white/10 px-5 py-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h2 className="truncate text-base font-semibold text-white">
                        {selected.title ?? "Untitled conversation"}
                      </h2>
                      <p className="mt-1 text-xs text-zinc-500">
                        {new Date(selected.startedAt).toLocaleString()} · {selected.turnCount} turns
                        {selected.avgTtfaMs ? ` · ${selected.avgTtfaMs}ms avg TTFA` : ""}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={handleContinue}
                        className="rounded-full bg-white px-4 py-2 text-sm font-medium text-black hover:bg-zinc-200 cursor-pointer"
                      >
                        Continue
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCopy()}
                        className="rounded-full border border-white/30 px-4 py-2 text-sm font-medium text-white hover:bg-white/10 cursor-pointer"
                      >
                        {copied ? "Copied" : "Copy"}
                      </button>
                      <button
                        type="button"
                        onClick={handleExport}
                        className="rounded-full border border-white/30 px-4 py-2 text-sm font-medium text-white hover:bg-white/10 cursor-pointer"
                      >
                        Export
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmingDeleteId(selected.id)}
                        className="rounded-full border border-white/30 px-4 py-2 text-sm font-medium text-white hover:bg-white/10 cursor-pointer"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                </div>

                <div className="max-h-[520px] overflow-y-auto px-5 py-4">
                  <TranscriptView transcripts={transcriptEntries} />
                </div>

                {selected.metrics.length > 0 && (
                  <div className="border-t border-white/10 px-5 py-4">
                    <button
                      type="button"
                      onClick={() => setShowMetrics((v) => !v)}
                      className="text-sm text-zinc-400 hover:text-white cursor-pointer"
                    >
                      {showMetrics ? "Hide latency details" : "Show latency details"}
                    </button>
                    {showMetrics && (
                      <div className="mt-3 flex flex-col gap-1.5">
                        {selected.metrics.map((m) => (
                          <div
                            key={m.id}
                            className="flex items-center justify-between rounded-lg border border-white/10 bg-black px-3 py-2 text-[11px] text-zinc-400"
                          >
                            <span className="truncate">{m.turnId}</span>
                            <span>
                              TTFA: <span className="text-white">{m.ttfaMs ?? "—"}ms</span> · TTFT:{" "}
                              {m.llmFirstTokenMs ?? "—"}ms · S1: {m.sentence1Ms ?? "—"}ms
                              {m.interrupted ? <span className="text-rose-400"> · interrupted</span> : null}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      </div>

      {confirmingDeleteId && selected?.id === confirmingDeleteId && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-4"
          role="dialog"
          aria-modal="true"
          aria-label="Delete conversation"
          onClick={() => setConfirmingDeleteId(null)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-white/15 bg-black p-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="text-lg font-semibold text-white">Delete conversation?</h2>
            <p className="mt-2 text-sm text-zinc-400">
              This will permanently delete this conversation and its transcripts. This action can’t be undone.
            </p>
            <div className="mt-6 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setConfirmingDeleteId(null)}
                className="rounded-full border border-white/30 px-4 py-2 text-sm font-medium text-white hover:bg-white/10 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleDelete(confirmingDeleteId)}
                className="rounded-full bg-white px-4 py-2 text-sm font-medium text-black hover:bg-zinc-200 cursor-pointer"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
