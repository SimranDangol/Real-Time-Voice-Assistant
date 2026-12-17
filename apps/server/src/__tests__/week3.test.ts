import "./env-setup.js";
import "./test-init.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { BargeInManager } from "../pipeline/bargein.js";
import { issueToken, verifyToken } from "../auth.js";
import { executeTool } from "../tools/index.js";
import { checkRateLimit, setCachedToolResult, getCachedToolResult } from "../redis.js";
import { prometheusRegistry, TurnTimer } from "../metrics.js";
import { shouldDropBinaryFrame, MAX_WS_BUFFERED_BYTES } from "../ws/backpressure.js";
import { parseClientMessage } from "../ws/protocol.js";
import { callMcpTool, closeMcpClients, getMcpTools } from "../mcp/client.js";

describe("Week 3: Barge-in & Turn Management", () => {
  it("creates turns and generates unique turn IDs", () => {
    const manager = new BargeInManager();
    const turn1 = manager.startTurn("Hello assistant");
    assert.match(turn1.turnId, /^t1-/);
    assert.equal(manager.getActiveTurn()?.userPrompt, "Hello assistant");

    const turn2 = manager.startTurn("Second query");
    assert.match(turn2.turnId, /^t2-/);
    assert.equal(manager.getActiveTurn()?.userPrompt, "Second query");
  });

  it("trims conversation history to only spoken sentences on barge-in", () => {
    const manager = new BargeInManager();
    const { turnId } = manager.startTurn("Tell me a story");

    manager.recordSpokenSentence(turnId, "Once upon a time there was a traveler.");
    // Assistant was about to say "They walked for three days.", but user interrupted!

    const interrupted = manager.interrupt();
    assert.ok(interrupted);
    assert.equal(interrupted.turnId, turnId);
    assert.equal(interrupted.spokenText, "Once upon a time there was a traveler.");

    const history = manager.getHistory();
    assert.equal(history.length, 2);
    assert.equal(history[0].role, "user");
    assert.equal(history[0].content, "Tell me a story");
    assert.equal(history[1].role, "assistant");
    assert.equal(history[1].content, "Once upon a time there was a traveler.");
  });

  it("stores full text on completed turns", () => {
    const manager = new BargeInManager();
    const { turnId } = manager.startTurn("What is 2 + 2?");
    manager.completeTurn(turnId, "Two plus two equals four.");

    const history = manager.getHistory();
    assert.equal(history.length, 2);
    assert.equal(history[1].content, "Two plus two equals four.");
  });
});

describe("Week 3: Short-Lived JWT Authentication", () => {
  it("issues and verifies valid JWT tokens", () => {
    const sessionId = "session-12345";
    const ip = "127.0.0.1";
    const { token, expiresIn } = issueToken(sessionId, ip);

    assert.ok(token);
    assert.equal(expiresIn, 600);

    const verified = verifyToken(token);
    assert.ok(verified);
    assert.equal(verified.sessionId, sessionId);
    assert.equal(verified.ip, ip);
  });

  it("rejects invalid or tampered tokens", () => {
    const verified = verifyToken("invalid.token.payload");
    assert.equal(verified, null);
  });
});

describe("Week 3: Voice Tools", () => {
  it("executes get_current_time tool", async () => {
    const result = await executeTool("get_current_time", { location: "Pokhara" });
    assert.match(result, /time in Nepal is/i);
  });

  it("executes set_reminder tool", async () => {
    const result = await executeTool("set_reminder", { task: "call mom", time: "5 PM" }, { userId: "test-user-1" });
    assert.equal(result, "I have set a reminder to call mom for 5 PM.");
  });

  it("executes get_weather with caching against a stubbed weather API", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("api.open-meteo.com/v1/forecast")) {
        return new Response(
          JSON.stringify({ current_weather: { temperature: 21.4, windspeed: 5 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch in weather test: ${url}`);
    }) as typeof fetch;

    try {
      const result = await executeTool("get_weather", { location: "Pokhara" });
      assert.match(result, /Pokhara/i);
      assert.match(result, /21°C/);

      // Verify the real API result was cached (no fabricated fallback)
      const cached = await getCachedToolResult("weather:pokhara");
      assert.ok(cached);
      assert.equal(cached, result);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("returns an honest error instead of fabricated weather when the API is unreachable", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("network unreachable");
    }) as typeof fetch;

    try {
      const result = await executeTool("get_weather", { location: "Tokyo" });
      assert.match(result, /couldn't reach the weather service/i);

      const cached = await getCachedToolResult("weather:tokyo");
      assert.equal(cached, null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Week 3: Rate Limiting & Cache", () => {
  it("enforces sliding/window rate limits", async () => {
    const testKey = `test-user-${Date.now()}`;
    const first = await checkRateLimit(testKey, 2, 10);
    assert.equal(first.allowed, true);
    assert.equal(first.remaining, 1);

    const second = await checkRateLimit(testKey, 2, 10);
    assert.equal(second.allowed, true);
    assert.equal(second.remaining, 0);

    const third = await checkRateLimit(testKey, 2, 10);
    assert.equal(third.allowed, false);
    assert.equal(third.remaining, 0);
  });

  it("stores and retrieves short-lived cache entries", async () => {
    const key = `cache-test-${Date.now()}`;
    await setCachedToolResult(key, "cached-value", 60);

    const retrieved = await getCachedToolResult(key);
    assert.equal(retrieved, "cached-value");
  });
});

describe("Week 3: Prometheus Observability Metrics", () => {
  it("observes turn latency in Prometheus histograms", async () => {
    const timer = new TurnTimer("t-test-metrics");
    timer.markLlmFirstToken();
    timer.markSentence1();
    timer.markFirstAudio();

    const output = await prometheusRegistry.metrics();
    assert.match(output, /voice_assistant_ttfa_ms_bucket/);
    assert.match(output, /voice_assistant_llm_ttft_ms_bucket/);
    assert.match(output, /voice_assistant_sentence1_ms_bucket/);
  });
});

describe("WebSocket Backpressure", () => {
  it("allows binary frames at or below the high-water mark and drops above it", () => {
    assert.equal(shouldDropBinaryFrame(0), false);
    assert.equal(shouldDropBinaryFrame(MAX_WS_BUFFERED_BYTES), false);
    assert.equal(shouldDropBinaryFrame(MAX_WS_BUFFERED_BYTES + 1), true);
  });
});

describe("WebSocket Text Input Protocol", () => {
  it("parses and trims user.text messages and rejects empty text", () => {
    const valid = parseClientMessage(JSON.stringify({ type: "user.text", text: "  Hello there  " }));
    assert.equal(valid.success, true);
    if (valid.success && valid.data.type === "user.text") {
      assert.equal(valid.data.text, "Hello there");
    }

    const empty = parseClientMessage(JSON.stringify({ type: "user.text", text: "   " }));
    assert.equal(empty.success, false);
  });
});

describe("MCP Tool Server & Client", () => {
  it("discovers voice tools dynamically via MCP listTools", async () => {
    const tools = await getMcpTools();
    const names = tools.map((t) => t.function.name);
    assert.ok(names.includes("get_weather"));
    assert.ok(names.includes("get_current_time"));
    assert.ok(names.includes("set_reminder"));
  });

  it("executes tools through MCP callTool", async () => {
    const reminder = await callMcpTool("set_reminder", { task: "submit application", time: "tomorrow" }, { context: { userId: "test-user-1" } });
    assert.equal(reminder, "I have set a reminder to submit application for tomorrow.");

    const time = await callMcpTool("get_current_time", { location: "London" });
    assert.match(time, /current time in London is/i);
  });

  after(async () => {
    await closeMcpClients();
  });
});
