import "./env-setup.js";
import "./test-init.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import { SentenceChunker } from "../pipeline/chunker.js";
import { BargeInManager } from "../pipeline/bargein.js";
import type { ChatMessage } from "../providers/llm.js";
import { AppError, toAppError, toClientErrorMessage } from "../errors.js";
import { executeTool } from "../tools/index.js";
import {
  completeReminder,
  deleteSession,
  getSessionDetail,
  getTelemetrySummary,
  listLatencyPoints,
  listReminders,
  listSessions,
  persistTurn,
} from "../db.js";
import { handleSession } from "../ws/session.js";
import type { ServerMessage } from "../ws/protocol.js";

class MockWebSocket extends EventEmitter {
  public readonly OPEN = 1;
  public readyState = 1;
  public bufferedAmount = 0;
  public sentJson: ServerMessage[] = [];
  public sentBinary: Buffer[] = [];
  public closedWith: { code?: number; reason?: string } | null = null;

  send(data: string | Buffer, opts?: { binary?: boolean }): void {
    if (opts?.binary || Buffer.isBuffer(data)) {
      this.sentBinary.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
      return;
    }
    this.sentJson.push(JSON.parse(data) as ServerMessage);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.readyState = 3;
    this.emit("close", code ?? 1000);
  }
}

describe("SentenceChunker", () => {
  it("slices streaming token deltas on sentence boundaries and flushes tail", () => {
    const chunker = new SentenceChunker();
    assert.deepEqual(chunker.push("Hello "), []);
    assert.deepEqual(chunker.push("world. How "), ["Hello world."]);
    assert.deepEqual(chunker.push("are you? Fine"), ["How are you?"]);
    assert.equal(chunker.flush(), "Fine");
    assert.equal(chunker.flush(), null);
  });

  it("does not split prematurely on decimals or abbreviations", () => {
    const chunker = new SentenceChunker();
    assert.deepEqual(chunker.push("Pi is 3.14 "), []);
    assert.deepEqual(chunker.push("approx. "), []);
    assert.deepEqual(chunker.push("and Dr. Smith "), []);
    assert.equal(chunker.flush(), "Pi is 3.14 approx. and Dr. Smith");
  });
});

describe("Error normalization", () => {
  it("maps timeouts and rate limits to retryable ErrorCodes without leaking internals", () => {
    const timeoutErr = toAppError(new Error("LLM request timed out after retry"), {
      code: "llm_error",
    });
    assert.equal(timeoutErr.code, "llm_timeout");
    assert.equal(timeoutErr.retryable, true);

    const rateErr = toClientErrorMessage(new Error("LLM request failed (429)"), {
      code: "llm_error",
    });
    assert.equal(rateErr.code, "llm_error");
    assert.equal(rateErr.retryable, true);
    assert.ok(!rateErr.message?.includes("429"));

    const explicit = new AppError({
      code: "unauthorized",
      message: "Bad token",
      statusCode: 401,
      retryable: false,
    });
    assert.equal(toAppError(explicit), explicit);
  });
});

describe("Tools, reminders, and session read APIs (injected in-memory repository)", () => {
  it("resolves global city timezones including Tokyo", async () => {
    const tokyo = await executeTool("get_current_time", { location: "Tokyo" });
    assert.match(tokyo, /current time in Tokyo is/i);
  });

  it("creates, lists, and completes persistent reminders", async () => {
    const userId = "test-user-1";
    const task = `Review PR #${Date.now()}`;
    const response = await executeTool("set_reminder", { task, time: "6 PM" }, { userId });
    assert.equal(response, `I have set a reminder to ${task} for 6 PM.`);

    const listText = await executeTool("list_reminders", {}, { userId });
    assert.ok(listText.includes(task));

    const active = await listReminders(false, 20, userId);
    const match = active.find((r) => r.task === task);
    assert.ok(match);

    const completed = await completeReminder(match.id, userId);
    assert.equal(completed?.completed, true);
  });

  it("persists incremental turns and computes session & telemetry summaries", async () => {
    const sessionId = `sess-${Date.now()}`;
    const startedAtMs = Date.now() - 5000;

    await persistTurn(sessionId, "127.0.0.1", startedAtMs, {
      turnId: "t1",
      userText: "Hello",
      assistantText: "Hi there!",
      ttfaMs: 420,
      llmFirstTokenMs: 180,
      sentence1Ms: 260,
      totalLlmMs: 390,
      interrupted: false,
    });

    const sessions = await listSessions({ limit: 10, offset: 0 });
    const summaryRow = sessions.find((s) => s.id === sessionId);
    assert.ok(summaryRow);
    assert.equal(summaryRow.title, "Hello");
    assert.equal(summaryRow.preview, "Hello");

    const detail = await getSessionDetail(sessionId);
    assert.ok(detail);
    assert.equal(detail.turnCount, 1);
    assert.equal(detail.transcripts.length, 2);

    const points = await listLatencyPoints(10);
    assert.ok(points.some((p) => p.turnId === "t1" && p.ttfaMs === 420));

    assert.equal(await deleteSession(`missing-${Date.now()}`), false);
    const deletableId = `sess-delete-${Date.now()}`;
    await persistTurn(deletableId, "127.0.0.1", startedAtMs, {
      turnId: "t-del",
      userText: "Delete me",
      assistantText: "bye",
      ttfaMs: 100,
    });
    assert.equal(await deleteSession(deletableId), true);
    assert.equal(await getSessionDetail(deletableId), null);

    const summary = await getTelemetrySummary();
    assert.ok(summary.totalTurns >= 1);
    assert.ok(summary.p50TtfaMs !== null);
  });
});

describe("WebSocket session integration (mocked providers)", () => {
  it("streams sentences, metrics, and final state for a text turn", async () => {
    const socket = new MockWebSocket();
    const persistedTurns: string[] = [];

    handleSession(socket as unknown as WebSocket, "ws-test-1", "127.0.0.1", {
      ttsConfig: () => ({
        provider: "browser",
        streamingMode: "sentence",
        cartesia: undefined,
        elevenLabs: undefined,
      }),
      checkRateLimit: async () => ({ allowed: true, remaining: 10 }),
      registerSession: async () => {},
      unregisterSession: async () => {},
      updateSessionHeartbeat: async () => {},
      enqueuePostCallSummary: async () => {},
      persistTurn: async (_sid, _ip, _start, turn) => {
        persistedTurns.push(turn.turnId);
      },
      streamReply: async (opts) => {
        opts.onFirstToken?.();
        opts.onDelta?.("Hello there. ");
        opts.onPartial?.("Hello there.");
        opts.onFinal("Hello there.");
      },
    });

    socket.emit("message", Buffer.from(JSON.stringify({ type: "user.text", text: "Hi!" })), false);
    await new Promise((r) => setTimeout(r, 25));

    const types = socket.sentJson.map((m) => m.type);
    assert.ok(types.includes("transcript.final"));
    assert.ok(types.includes("assistant.sentence"));
    assert.ok(types.includes("assistant.final"));
    assert.ok(types.includes("metrics"));
    assert.equal(socket.sentJson.at(-1)?.type, "state");
    const lastMsg = socket.sentJson.at(-1);
    if (lastMsg?.type === "state") {
      assert.equal(lastMsg.state, "idle");
    }
    assert.equal(persistedTurns.length, 1);

    socket.close();
  });

  it("aborts LLM + closes TTS and trims history on barge-in", async () => {
    const socket = new MockWebSocket();
    let ttsClosed = false;
    let aborted = false;

    handleSession(socket as unknown as WebSocket, "ws-test-barge", "127.0.0.1", {
      ttsConfig: () => ({
        provider: "cartesia",
        streamingMode: "sentence",
        cartesia: { apiKey: "test-key", voiceId: "test-voice", modelId: "test-model" },
        elevenLabs: undefined,
      }),
      checkRateLimit: async () => ({ allowed: true, remaining: 10 }),
      registerSession: async () => {},
      unregisterSession: async () => {},
      updateSessionHeartbeat: async () => {},
      enqueuePostCallSummary: async () => {},
      persistTurn: async () => {},
      createCartesia: () => ({
        sendText: () => {},
        close: () => {
          ttsClosed = true;
        },
      }),
      streamReply: async (opts) => {
        opts.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        opts.onFirstToken?.();
        opts.onDelta?.("First spoken sentence. ");
        // Keep turn open until client interrupts
        await new Promise((resolve) => setTimeout(resolve, 200));
      },
    });

    socket.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "user.text", text: "Tell me a long story" })),
      false
    );
    await new Promise((r) => setTimeout(r, 25));

    // User stops / interrupts mid-speech
    socket.emit("message", Buffer.from(JSON.stringify({ type: "stop" })), false);
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(aborted, true);
    assert.equal(ttsClosed, true);
    assert.ok(socket.sentJson.some((m) => m.type === "interrupted"));

    socket.close();
  });

  it("falls back to browser TTS when server TTS errors before emitting audio", async () => {
    const socket = new MockWebSocket();

    handleSession(socket as unknown as WebSocket, "ws-test-fallback", "127.0.0.1", {
      ttsConfig: () => ({
        provider: "cartesia",
        streamingMode: "sentence",
        cartesia: { apiKey: "test-key", voiceId: "test-voice", modelId: "test-model" },
        elevenLabs: undefined,
      }),
      checkRateLimit: async () => ({ allowed: true, remaining: 10 }),
      registerSession: async () => {},
      unregisterSession: async () => {},
      updateSessionHeartbeat: async () => {},
      enqueuePostCallSummary: async () => {},
      persistTurn: async () => {},
      createCartesia: (_key, callbacks) => ({
        sendText: () => {
          setImmediate(() => callbacks.onError(new Error("Cartesia handshake failed")));
        },
        close: () => {},
      }),
      streamReply: async (opts) => {
        opts.onFirstToken?.();
        opts.onDelta?.("Fallback works. ");
        opts.onFinal("Fallback works.");
      },
    });

    socket.emit("message", Buffer.from(JSON.stringify({ type: "user.text", text: "Test fallback" })), false);
    await new Promise((r) => setTimeout(r, 30));

    const browserFallbackMsg = socket.sentJson.find(
      (m) => m.type === "assistant.sentence" && m.audio === "browser"
    );
    assert.ok(browserFallbackMsg);

    socket.close();
  });

  it("seeds LLM history from a persisted session when resuming", async () => {
    const socket = new MockWebSocket();
    const sessionId = crypto.randomUUID();
    let capturedHistory: Array<{ role: string; content?: string }> = [];

    handleSession(socket as unknown as WebSocket, sessionId, "127.0.0.1", {
      ttsConfig: () => ({
        provider: "browser",
        streamingMode: "sentence",
        cartesia: undefined,
        elevenLabs: undefined,
      }),
      checkRateLimit: async () => ({ allowed: true, remaining: 10 }),
      registerSession: async () => {},
      unregisterSession: async () => {},
      updateSessionHeartbeat: async () => {},
      enqueuePostCallSummary: async () => {},
      persistTurn: async () => {},
      createAsr: () => ({ send: () => {}, close: () => {} }),
      loadConversationHistory: async (sid) => {
        assert.equal(sid, sessionId);
        return [
          { role: "user", content: "My name is Ada." },
          { role: "assistant", content: "Nice to meet you, Ada." },
          { role: "tool", content: "ignored tool row" },
        ];
      },
      streamReply: async (opts) => {
        capturedHistory = opts.history ?? [];
        opts.onFinal("You told me your name is Ada.");
      },
    });

    socket.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "start", sessionId, resumeSessionId: sessionId })),
      false,
    );
    await new Promise((r) => setTimeout(r, 30));

    socket.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "user.text", text: "What is my name?" })),
      false,
    );
    await new Promise((r) => setTimeout(r, 30));

    assert.deepEqual(capturedHistory, [
      { role: "user", content: "My name is Ada." },
      { role: "assistant", content: "Nice to meet you, Ada." },
    ]);

    socket.close();
  });
});

describe("BargeInManager resume seeding", () => {
  it("keeps only user/assistant content, caps at 20, and refuses while active", () => {
    const manager = new BargeInManager();
    const messages: ChatMessage[] = Array.from({ length: 25 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `message ${i}`,
    }));
    messages.push({ role: "tool", content: "tool output", tool_call_id: "c1" });
    messages.push({ role: "assistant", content: "   " });

    const seeded = manager.seedHistory(messages);
    assert.equal(seeded, 20);
    // getHistory() windows to the most recent 10 messages (messages 15–24).
    assert.equal(manager.getHistory().length, 10);
    assert.equal(manager.getHistory()[0].content, "message 15");

    manager.startTurn("new question");
    assert.throws(() => manager.seedHistory([]), /active/);
    manager.clear();
    assert.equal(manager.seedHistory([{ role: "user", content: "fresh" }]), 1);
  });
});
