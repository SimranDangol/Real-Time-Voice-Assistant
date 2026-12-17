import type { WebSocket } from "ws";
import { logger } from "../logger.js";
import {
  parseClientMessage,
  type AssistantState,
  type ServerMessage,
} from "./protocol.js";
import { createDeepgramASR, type ASRHandle } from "../providers/asr.deepgram.js";
import { streamAssistantReply, type ChatMessage } from "../providers/llm.js";
import {
  getConfig,
  type CartesiaConfig,
  type ElevenLabsConfig,
  type TtsProviderSetting,
  type TtsStreamingMode,
} from "../config.js";
import { SentenceChunker } from "../pipeline/chunker.js";
import { BargeInManager } from "../pipeline/bargein.js";
import { TurnTimer, activeSessionsGauge, interruptedTurnsCounter } from "../metrics.js";
import { createCartesiaTTS } from "../providers/tts.cartesia.js";
import { createElevenLabsTTS } from "../providers/tts.elevenlabs.js";
import type { ServerTtsProvider, TtsHandle } from "../providers/tts.types.js";
import {
  registerSession,
  unregisterSession,
  updateSessionHeartbeat,
  checkRateLimit,
} from "../redis.js";
import { enqueuePostCallSummary, type TurnSummary } from "../queue.js";
import { persistTurn, getSessionDetail } from "../db.js";
import { captureError } from "../sentry.js";
import { MAX_WS_BUFFERED_BYTES, shouldDropBinaryFrame } from "./backpressure.js";
import { toClientErrorMessage } from "../errors.js";

export { MAX_WS_BUFFERED_BYTES, shouldDropBinaryFrame };

/**
 * TTS selection for a session. Sourced from validated server config in
 * production; unit tests inject an explicit value instead of mutating
 * process env.
 */
export interface SessionTtsConfig {
  provider: TtsProviderSetting;
  streamingMode: TtsStreamingMode;
  cartesia: CartesiaConfig | undefined;
  elevenLabs: ElevenLabsConfig | undefined;
}

export interface SessionDependencies {
  createAsr: typeof createDeepgramASR;
  streamReply: typeof streamAssistantReply;
  createCartesia: typeof createCartesiaTTS;
  createElevenLabs: typeof createElevenLabsTTS;
  checkRateLimit: typeof checkRateLimit;
  registerSession: typeof registerSession;
  unregisterSession: typeof unregisterSession;
  updateSessionHeartbeat: typeof updateSessionHeartbeat;
  enqueuePostCallSummary: typeof enqueuePostCallSummary;
  persistTurn: typeof persistTurn;
  ttsConfig: () => SessionTtsConfig;
  loadConversationHistory: (sessionId: string, userId?: string) => Promise<ChatMessage[]>;
  userId?: string;
}

function defaultTtsConfig(): SessionTtsConfig {
  const config = getConfig();
  return {
    provider: config.ttsProvider,
    streamingMode: config.ttsStreamingMode,
    cartesia: config.cartesia,
    elevenLabs: config.elevenLabs,
  };
}

async function defaultLoadConversationHistory(sessionId: string, userId?: string): Promise<ChatMessage[]> {
  const detail = await getSessionDetail(sessionId, userId);
  if (!detail) return [];
  return detail.transcripts
    .filter((t) => t.role === "user" || t.role === "assistant")
    .map((t) => ({ role: t.role as "user" | "assistant", content: t.content }));
}

const DEFAULT_DEPS: SessionDependencies = {
  createAsr: createDeepgramASR,
  streamReply: streamAssistantReply,
  createCartesia: createCartesiaTTS,
  createElevenLabs: createElevenLabsTTS,
  checkRateLimit,
  registerSession,
  unregisterSession,
  updateSessionHeartbeat,
  enqueuePostCallSummary,
  persistTurn,
  ttsConfig: defaultTtsConfig,
  loadConversationHistory: defaultLoadConversationHistory,
};

/** Send a typed JSON message to the browser. */
function send(socket: WebSocket, msg: ServerMessage): void {
  if (socket.readyState === socket.OPEN) {
    socket.send(JSON.stringify(msg));
  }
}

/** Send a binary audio chunk to the browser, dropping frames under backpressure. */
function sendBinary(socket: WebSocket, data: Buffer): boolean {
  if (socket.readyState !== socket.OPEN) return false;
  if (shouldDropBinaryFrame(socket.bufferedAmount)) return false;
  socket.send(data, { binary: true });
  return true;
}

/**
 * Manages one WebSocket session:
 *  - Turn State Machine (idle -> listening -> thinking -> speaking -> idle)
 *  - Barge-in with immediate AbortController cancellation & history trimming
 *  - Tool execution by voice with Redis short-lived caching
 *  - Redis rate-limiting and session registry
 *  - Incremental crash-safe turn persistence + BullMQ post-call summary
 */
export function handleSession(
  socket: WebSocket,
  sessionId: string,
  ip: string,
  depsOverride: Partial<SessionDependencies> = {}
): void {
  const deps: SessionDependencies = { ...DEFAULT_DEPS, ...depsOverride };
  const log = logger.child({ sessionId, ip });
  log.info("Session connected");

  let state: AssistantState = "idle";
  const sessionStartTime = Date.now();
  const sessionTurns: TurnSummary[] = [];
  let finalized = false;

  const bargeInManager = new BargeInManager();
  let asr: ASRHandle | null = null;
  let startingAsr = false;
  let activeTurnId: string | null = null;
  let currentAudioTurnId: string | null = null;
  let currentAudioTimer: TurnTimer | null = null;
  let currentTurn: { turnId: string; timer: TurnTimer; userText: string } | null = null;
  let selectedTtsProvider: ServerTtsProvider | null = null;
  let receivedAudioForTurn = false;
  let ttsSafetyTimeout: NodeJS.Timeout | null = null;
  let turnSentences: Array<{
    turnId: string;
    sentenceIndex: number;
    text: string;
    isLast: boolean;
  }> = [];
  const failedTtsProviders = new Set<ServerTtsProvider>();

  activeSessionsGauge.inc();
  void deps
    .registerSession(sessionId, ip, { userAgent: "voice-assistant-web", userId: deps.userId })
    .catch((err) => log.warn({ err: err instanceof Error ? err.message : String(err) }, "Failed to register session in Redis"));

  const setState = (next: AssistantState) => {
    state = next;
    send(socket, { type: "state", state });
  };

  /** Return to listening when mic ASR is active, otherwise idle (e.g. text-only mode). */
  const returnToRestState = () => {
    setState(asr ? "listening" : "idle");
  };

  const clearTtsSafetyTimeout = () => {
    if (ttsSafetyTimeout) {
      clearTimeout(ttsSafetyTimeout);
      ttsSafetyTimeout = null;
    }
  };

  let ttsStream: TtsHandle | null = null;
  let lastAudioTurnId: string | null = null;
  let ensureTts: () => TtsHandle | null = () => null;

  const handleTtsFailure = (provider: ServerTtsProvider, err: Error) => {
    if (selectedTtsProvider !== provider) return;
    log.warn({ provider, errorName: err.name }, "Streaming TTS failed; selecting a fallback");
    captureError(err, { component: "tts", provider });
    failedTtsProviders.add(provider);

    clearTtsSafetyTimeout();
    const failedStream = ttsStream;
    ttsStream = null;
    selectedTtsProvider = null;
    failedStream?.close();

    const fallback = ensureTts();
    if (!receivedAudioForTurn && turnSentences.length > 0) {
      if (fallback) {
        for (const s of turnSentences) {
          fallback.sendText(s.text, s.isLast);
        }
      } else {
        for (const s of turnSentences) {
          send(socket, {
            type: "assistant.sentence",
            ...s,
            audio: "browser",
            provider: "browser",
          });
        }
        if (state === "speaking" && !activeTurnId) {
          currentAudioTurnId = null;
          currentAudioTimer = null;
          returnToRestState();
        }
      }
    }
  };

  const createTtsCallbacks = (provider: ServerTtsProvider) => ({
    onAudioChunk(chunk: Buffer) {
      if (selectedTtsProvider !== provider) return;
      const turnId = activeTurnId ?? currentAudioTurnId;
      if (turnId) {
        receivedAudioForTurn = true;
        const timer = currentTurn?.turnId === turnId ? currentTurn.timer : currentAudioTimer;
        timer?.markFirstAudio();
        if (turnId !== lastAudioTurnId) {
          lastAudioTurnId = turnId;
          send(socket, { type: "audio.turn", turnId, provider });
          const m = timer?.getMetrics();
          if (m && m.ttfaMs !== null) {
            log.info({ turnId, ttfaMs: m.ttfaMs }, "Streaming TTS TTFA measured");
            send(socket, {
              type: "metrics",
              turnId,
              ttfaMs: m.ttfaMs,
              llmFirstTokenMs: m.llmFirstTokenMs,
              sentence1Ms: m.sentence1Ms,
              totalLlmMs: m.totalLlmMs,
            });
            const lastTurn = sessionTurns.find((t) => t.turnId === turnId);
            if (lastTurn) {
              lastTurn.ttfaMs = m.ttfaMs;
              void deps
                .persistTurn(sessionId, ip, sessionStartTime, lastTurn, deps.userId)
                .catch((err) => log.warn({ err, turnId }, "Failed to update turn TTFA"));
            }
          }
        }
        if (sendBinary(socket, chunk)) {
          log.info({ turnId, bytes: chunk.length }, "Sent PCM audio chunk to client");
        } else {
          log.warn(
            { turnId, bufferedAmount: socket.bufferedAmount, bytes: chunk.length },
            "Dropped PCM audio chunk due to WebSocket backpressure"
          );
        }
      } else {
        log.warn({ bytes: chunk.length }, "Dropped audio chunk: no active turn ID");
      }
    },
    onError(err: Error) {
      handleTtsFailure(provider, err);
    },
    onDone() {
      if (selectedTtsProvider !== provider) return;
      log.info({ currentAudioTurnId }, "TTS streaming completed for turn");
      clearTtsSafetyTimeout();
      currentAudioTurnId = null;
      currentAudioTimer = null;
      if (state === "speaking") {
        returnToRestState();
      }
    },
    onDisconnect() {
      handleTtsFailure(provider, new Error("Streaming TTS disconnected"));
    },
  });

  ensureTts = () => {
    if (ttsStream) return ttsStream;

    const tts = deps.ttsConfig();
    const preference: ServerTtsProvider[] =
      tts.provider === "cartesia"
        ? ["cartesia", "elevenlabs"]
        : tts.provider === "elevenlabs"
          ? ["elevenlabs", "cartesia"]
          : tts.provider === "browser"
            ? []
            : ["cartesia", "elevenlabs"];

    for (const candidate of preference) {
      if (failedTtsProviders.has(candidate)) continue;
      if (candidate === "cartesia" && tts.cartesia) {
        selectedTtsProvider = candidate;
        ttsStream = deps.createCartesia(
          tts.cartesia.apiKey,
          createTtsCallbacks(candidate),
          log,
          tts.cartesia.voiceId,
          tts.cartesia.modelId,
        );
        break;
      }
      if (candidate === "elevenlabs" && tts.elevenLabs) {
        selectedTtsProvider = candidate;
        ttsStream = deps.createElevenLabs(
          tts.elevenLabs.apiKey,
          createTtsCallbacks(candidate),
          log,
          tts.elevenLabs.voiceId,
          tts.elevenLabs.modelId,
        );
        break;
      }
    }
    return ttsStream;
  };

  const closeTts = () => {
    clearTtsSafetyTimeout();
    ttsStream?.close();
    ttsStream = null;
    selectedTtsProvider = null;
    currentAudioTurnId = null;
    currentAudioTimer = null;
  };

  /**
   * Immediate barge-in interrupt: called when user begins speaking while the assistant
   * is either thinking or speaking.
   */
  const triggerBargeIn = () => {
    if ((state === "speaking" || state === "thinking") && (activeTurnId || currentAudioTurnId)) {
      const interruptedTurnId = activeTurnId ?? currentAudioTurnId ?? "unknown";
      log.info({ turnId: interruptedTurnId, state }, "⚡ Barge-in triggered by user interruption");
      interruptedTurnsCounter.inc();

      const interruptInfo = bargeInManager.interrupt();
      activeTurnId = null;
      currentAudioTurnId = null;

      closeTts();
      send(socket, { type: "interrupted", turnId: interruptedTurnId });

      if (currentTurn) {
        const turnMetrics = currentTurn.timer.getMetrics();
        log.info(
          {
            turnId: interruptedTurnId,
            ttfaMs: turnMetrics.ttfaMs,
            llmFirstTokenMs: turnMetrics.llmFirstTokenMs,
            sentence1Ms: turnMetrics.sentence1Ms,
            totalLlmMs: turnMetrics.totalLlmMs,
            interrupted: true,
          },
          "Turn metrics"
        );
        const turnSummary: TurnSummary = {
          turnId: interruptedTurnId,
          userText: currentTurn.userText,
          assistantText: interruptInfo?.spokenText ?? "",
          ttfaMs: turnMetrics.ttfaMs,
          llmFirstTokenMs: turnMetrics.llmFirstTokenMs,
          sentence1Ms: turnMetrics.sentence1Ms,
          totalLlmMs: turnMetrics.totalLlmMs,
          interrupted: true,
        };
        sessionTurns.push(turnSummary);
        void deps
          .persistTurn(sessionId, ip, sessionStartTime, turnSummary, deps.userId)
          .catch((err) => log.warn({ err, turnId: interruptedTurnId }, "Failed incremental turn persistence"));
        currentTurn = null;
      }

      returnToRestState();
    }
  };

  const handleFinalTranscript = async (userText: string) => {
    const trimmed = userText.trim();
    if (!trimmed) return;

    if (state === "speaking" || state === "thinking") {
      triggerBargeIn();
    }

    const { turnId, controller } = bargeInManager.startTurn(trimmed);
    activeTurnId = turnId;
    currentAudioTurnId = turnId;
    receivedAudioForTurn = false;
    turnSentences = [];
    setState("thinking");

    const timer = new TurnTimer(turnId);
    currentAudioTimer = timer;
    currentTurn = { turnId, timer, userText: trimmed };
    const chunker = new SentenceChunker();
    const bufferedTts = deps.ttsConfig().streamingMode === "buffered";
    let bufferedReply = "";
    let sentenceIndex = 0;

    log.info({ turnId }, "Generating assistant reply");

    const emitSentence = (sentence: string, isLast: boolean) => {
      if (!sentence) return;
      bargeInManager.recordSpokenSentence(turnId, sentence);

      if (sentenceIndex === 0) {
        timer.markSentence1();
        if (!ttsStream) timer.markFirstAudio();
        setState("speaking");

        const metrics = timer.getMetrics();
        log.info({ turnId, metrics }, "First sentence ready");
        send(socket, {
          type: "metrics",
          turnId,
          ttfaMs: metrics.ttfaMs,
          llmFirstTokenMs: metrics.llmFirstTokenMs,
          sentence1Ms: metrics.sentence1Ms,
        });
      }

      turnSentences.push({ turnId, sentenceIndex, text: sentence, isLast });
      ttsStream?.sendText(sentence, isLast);
      send(socket, {
        type: "assistant.sentence",
        turnId,
        sentenceIndex: sentenceIndex++,
        text: sentence,
        isLast,
        audio: ttsStream ? "pcm" : "browser",
        provider: ttsStream && selectedTtsProvider ? selectedTtsProvider : "browser",
      });
    };

    try {
      ensureTts();

      await deps.streamReply({
        prompt: trimmed,
        history: bargeInManager.getHistory().slice(0, -1),
        signal: controller.signal,
        log,
        userId: deps.userId,

        onFirstToken() {
          if (controller.signal.aborted) return;
          timer.markLlmFirstToken();
          log.info({ turnId, ttftMs: timer.getMetrics().llmFirstTokenMs }, "LLM first token received");
        },

        onToolCall(toolName, args, result) {
          if (controller.signal.aborted) return;
          log.info({ turnId, tool: toolName }, "Notifying client of voice tool call");
          send(socket, {
            type: "assistant.tool",
            turnId,
            tool: toolName,
            args,
            result,
          });
        },

        onDelta(delta) {
          if (controller.signal.aborted) return;

          if (bufferedTts) {
            bufferedReply += delta;
            return;
          }
          for (const sentence of chunker.push(delta)) emitSentence(sentence, false);
        },

        onPartial(fullText) {
          if (controller.signal.aborted) return;
          send(socket, { type: "assistant.partial", text: fullText });
        },

        onFinal(fullText) {
          if (controller.signal.aborted) return;
          timer.markLlmEnd();

          let sentences: string[];
          if (bufferedTts) {
            const completed = chunker.push(bufferedReply || fullText);
            const remaining = chunker.flush();
            sentences = remaining ? [...completed, remaining] : completed;
          } else {
            const remaining = chunker.flush();
            sentences = remaining ? [remaining] : [];
          }
          if (sentences.length > 0) {
            sentences.forEach((sentence, index) =>
              emitSentence(sentence, index === sentences.length - 1)
            );
          } else {
            ttsStream?.sendText("", true);
          }

          send(socket, { type: "assistant.final", text: fullText });

          const finalMetrics = timer.getMetrics();
          send(socket, {
            type: "metrics",
            turnId,
            ttfaMs: finalMetrics.ttfaMs,
            llmFirstTokenMs: finalMetrics.llmFirstTokenMs,
            sentence1Ms: finalMetrics.sentence1Ms,
            totalLlmMs: finalMetrics.totalLlmMs,
          });

          bargeInManager.completeTurn(turnId, fullText);

          const turnSummary: TurnSummary = {
            turnId,
            userText: trimmed,
            assistantText: fullText,
            ttfaMs: finalMetrics.ttfaMs,
            llmFirstTokenMs: finalMetrics.llmFirstTokenMs,
            sentence1Ms: finalMetrics.sentence1Ms,
            totalLlmMs: finalMetrics.totalLlmMs,
            interrupted: false,
          };
          sessionTurns.push(turnSummary);
          void deps
            .persistTurn(sessionId, ip, sessionStartTime, turnSummary, deps.userId)
            .catch((err) => log.warn({ err, turnId }, "Failed incremental turn persistence"));

          activeTurnId = null;
          if (!ttsStream) {
            currentAudioTurnId = null;
            currentAudioTimer = null;
            returnToRestState();
          } else {
            clearTtsSafetyTimeout();
            ttsSafetyTimeout = setTimeout(() => {
              if (currentAudioTurnId === turnId) {
                currentAudioTurnId = null;
                currentAudioTimer = null;
                if (state === "speaking") {
                  returnToRestState();
                }
              }
            }, 8000);
          }
          log.info(
            {
              turnId,
              ttfaMs: finalMetrics.ttfaMs,
              llmFirstTokenMs: finalMetrics.llmFirstTokenMs,
              sentence1Ms: finalMetrics.sentence1Ms,
              totalLlmMs: finalMetrics.totalLlmMs,
              interrupted: false,
              metrics: finalMetrics,
            },
            "Turn metrics"
          );
        },

        onError(err) {
          log.error({ turnId, errorName: err.name, errorMessage: err.message }, "LLM generation error");
          captureError(err, { component: "llm" });
          bargeInManager.interrupt();
          closeTts();
          if (!controller.signal.aborted) {
            send(socket, toClientErrorMessage(err, { code: "llm_error", retryable: true, component: "llm" }));
          }
          activeTurnId = null;
          currentTurn = null;
          returnToRestState();
        },
      });
    } catch (err) {
      log.error({ turnId, errorName: err instanceof Error ? err.name : "unknown" }, "LLM generation failed");
      captureError(err, { component: "llm" });
      bargeInManager.interrupt();
      closeTts();
      if (!controller.signal.aborted) {
        send(
          socket,
          toClientErrorMessage(err, { code: "llm_unavailable", retryable: true, component: "llm" })
        );
      }
      activeTurnId = null;
      currentTurn = null;
      returnToRestState();
    }
  };

  // Heartbeat & session lifecycle timers
  const heartbeatInterval = setInterval(() => {
    void deps.updateSessionHeartbeat(sessionId);
    if (socket.readyState === socket.OPEN) {
      send(socket, { type: "pong" });
    }
  }, 30000);

  // Maximum session length safeguard (15 minutes)
  const maxSessionTimeout = setTimeout(() => {
    log.info("Max session duration reached (15m), closing session gracefully");
    send(
      socket,
      toClientErrorMessage(new Error("Max session duration reached"), {
        code: "session_timeout",
        retryable: false,
        message: "Max session duration reached",
      })
    );
    socket.close(1000, "Max session duration");
  }, 15 * 60 * 1000);

  // ── Incoming messages ──────────────────────────────────────────────────────
  socket.on("message", (data: Buffer, isBinary: boolean) => {
    if (isBinary) {
      if ((state === "listening" || state === "thinking" || state === "speaking") && asr) {
        asr.send(data);
      }
      return;
    }

    const result = parseClientMessage(data.toString());
    if (!result.success) {
      send(
        socket,
        toClientErrorMessage(new Error("Invalid client message"), {
          code: "invalid_message",
          retryable: false,
        })
      );
      return;
    }

    const msg = result.data;

    if (msg.type === "ping") {
      send(socket, { type: "pong" });
      return;
    }

    if (msg.type === "start") {
      if (asr || startingAsr) return;
      startingAsr = true;
      if (state === "speaking" || state === "thinking") {
        triggerBargeIn();
      }

      void deps
        .checkRateLimit(`session_start:${ip}`, 20, 60)
        .then(async ({ allowed }) => {
          if (!allowed) {
            log.warn({ ip }, "Session start rejected: rate limit exceeded");
            send(
              socket,
              toClientErrorMessage(new Error("Rate limit exceeded"), {
                code: "rate_limit_exceeded",
                retryable: true,
                message: "Too many sessions from this IP. Please wait a minute.",
              })
            );
            socket.close(1008, "Rate limit exceeded");
            return;
          }

          // Required, validated at startup — guaranteed present here.
          const apiKey = getConfig().deepgramApiKey;

          setState("listening");
          log.info("Listening started");

          // Resume a past conversation (dashboard "Continue"): seed LLM
          // history from the persisted session this socket is bound to.
          // A mismatched id is ignored — the JWT-bound session wins.
          if (msg.resumeSessionId) {
            if (msg.resumeSessionId !== sessionId) {
              log.warn(
                { resumeSessionId: msg.resumeSessionId },
                "Ignoring resume request: does not match authenticated session",
              );
            } else {
              try {
                const history = await deps.loadConversationHistory(sessionId, deps.userId);
                const seeded = bargeInManager.seedHistory(history);
                log.info({ seededMessages: seeded }, "Resumed past conversation history");
              } catch (err) {
                log.warn(
                  { err: err instanceof Error ? err.message : String(err) },
                  "Failed to load history for resumed session; continuing without it",
                );
              }
            }
          }

          asr = deps.createAsr(
            apiKey,
            {
              onPartial(text) {
                if (state === "speaking" && text.trim().length >= 4) {
                  log.info({ partialText: text }, "Barge-in triggered by user interruption");
                  triggerBargeIn();
                }
                send(socket, { type: "transcript.partial", text });
              },
              onFinal(text) {
                send(socket, { type: "transcript.final", text });
                log.info("Final transcript received");
                void handleFinalTranscript(text);
              },
              onError(err) {
                log.error({ errorName: err.name }, "ASR error");
                captureError(err, { component: "asr" });
                send(
                  socket,
                  toClientErrorMessage(err, {
                    code: "asr_error",
                    retryable: true,
                    component: "asr",
                  })
                );
              },
              onClose() {
                asr = null;
                if (state === "listening") {
                  setState("idle");
                }
              },
            },
            log
          );
        })
        .catch((err) => {
          log.error({ err }, "Failed to start ASR session");
          captureError(err, { component: "asr" });
          send(
            socket,
            toClientErrorMessage(err, { code: "asr_error", retryable: true, component: "asr" })
          );
        })
        .finally(() => {
          startingAsr = false;
        });
    }

    if (msg.type === "stop") {
      log.info("Listening stopped by client");
      if (activeTurnId) {
        send(socket, { type: "interrupted", turnId: activeTurnId });
      }
      triggerBargeIn();
      closeTts();
      asr?.close();
      asr = null;
      setState("idle");
      currentTurn = null;
    }

    if (msg.type === "user.text") {
      void deps
        .checkRateLimit(`user_text:${ip}`, 30, 60)
        .then(({ allowed }) => {
          if (!allowed) {
            log.warn({ ip }, "Text turn rejected: rate limit exceeded");
            send(
              socket,
              toClientErrorMessage(new Error("Rate limit exceeded"), {
                code: "rate_limit_exceeded",
                retryable: true,
                message: "Too many messages from this IP. Please wait a minute.",
              })
            );
            return;
          }
          send(socket, { type: "transcript.final", text: msg.text });
          log.info("Text input received");
          void handleFinalTranscript(msg.text);
        })
        .catch((err) => {
          log.error({ err }, "Failed to handle user.text message");
          captureError(err, { component: "ws" });
          send(
            socket,
            toClientErrorMessage(err, { code: "internal_error", retryable: true })
          );
        });
    }
  });

  // ── Session Teardown & Post-Call BullMQ Job ───────────────────────────────
  const finalizeSession = () => {
    if (finalized) return;
    finalized = true;

    activeSessionsGauge.dec();
    clearInterval(heartbeatInterval);
    clearTimeout(maxSessionTimeout);
    clearTtsSafetyTimeout();

    triggerBargeIn();
    closeTts();
    asr?.close();
    asr = null;
    currentTurn = null;

    void deps
      .unregisterSession(sessionId)
      .catch((err) => log.warn({ err: err instanceof Error ? err.message : String(err) }, "Failed to unregister session in Redis"));

    const endedAtMs = Date.now();
    const durationMs = endedAtMs - sessionStartTime;
    void deps
      .enqueuePostCallSummary({
        sessionId,
        ip,
        startedAtMs: sessionStartTime,
        endedAtMs,
        durationMs,
        turnCount: sessionTurns.length,
        turns: sessionTurns,
        userId: deps.userId,
      })
      .catch((err) => {
        log.error({ err }, "Failed to persist post-call session data");
      });
  };

  socket.on("close", (code) => {
    log.info({ code }, "Session disconnected");
    finalizeSession();
  });

  socket.on("error", (err) => {
    log.error({ err }, "Socket error");
    finalizeSession();
  });
}
