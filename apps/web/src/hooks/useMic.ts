"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  parseServerMessage,
  type AssistantState,
  type ServerMessage,
  type TtsProviderName,
} from "@voice-assistant/shared";
import type { TranscriptEntry } from "@/components/TranscriptView";
import { getWsUrl, getServerBaseUrl } from "@/lib/env";

export type { AssistantState, TtsProviderName };

export type ConnectionStatus =
  | "disconnected"
  | "connecting"
  | "waking_server"
  | "connected"
  | "reconnecting"
  | "error";

export interface LatencyMetrics {
  turnId: string;
  ttfaMs: number | null;
  llmFirstTokenMs: number | null;
  sentence1Ms: number | null;
  totalLlmMs?: number | null;
}

export interface ErrorInfo {
  message: string;
  retryable: boolean;
  code?: string;
}

function formatMicError(err: unknown): string {
  if (err && typeof err === "object" && "name" in err) {
    const name = String((err as { name: unknown }).name);
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      return "Microphone permission denied. Allow mic access in your browser site settings and retry.";
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      return "No microphone detected. Connect a mic or use text chat on the right.";
    }
    if (name === "NotReadableError" || name === "TrackStartError") {
      return "Microphone is in use by another application. Close it and retry.";
    }
  }
  return err instanceof Error ? err.message : "Microphone access failed";
}

export function useMic() {
  const [isListening, setIsListening] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [isTextSending, setIsTextSending] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("disconnected");
  const [assistantState, setAssistantState] = useState<AssistantState>("idle");
  const assistantStateRef = useRef<AssistantState>("idle");
  const [transcripts, setTranscripts] = useState<TranscriptEntry[]>([]);
  const [metrics, setMetrics] = useState<LatencyMetrics | null>(null);
  const [activeTtsProvider, setActiveTtsProvider] = useState<TtsProviderName | null>(null);
  const [errorInfo, setErrorInfo] = useState<ErrorInfo | null>(null);
  const [headphonesMode, setHeadphonesMode] = useState<boolean>(false);
  const [micLevel, setMicLevel] = useState<number>(0);
  const [toolEventVersion, setToolEventVersion] = useState<number>(0);
  const headphonesModeRef = useRef<boolean>(false);
  headphonesModeRef.current = headphonesMode;

  const wsRef = useRef<WebSocket | null>(null);
  const connectPromiseRef = useRef<Promise<WebSocket> | null>(null);
  const intentionalCloseRef = useRef<boolean>(false);
  const reconnectAttemptsRef = useRef<number>(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pongTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wakingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const captureCtxRef = useRef<AudioContext | null>(null);
  const playbackCtxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const workletRef = useRef<AudioWorkletNode | null>(null);
  const userPartialIdRef = useRef<string | null>(null);
  const assistantPartialIdRef = useRef<string | null>(null);

  const speechQueueRef = useRef<string[]>([]);
  const isPlayingRef = useRef<boolean>(false);
  const nextPlayTimeRef = useRef<number>(0);

  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const speechCancelledTurnRef = useRef<string | null>(null);
  const pcmTurnIdRef = useRef<string | null>(null);
  const pcmMutedRef = useRef<boolean>(false);
  const selectedVoiceRef = useRef<SpeechSynthesisVoice | null>(null);
  // Past session to resume (dashboard "Continue conversation"). Bound into
  // the auth token + start message; cleared on resetSession.
  const pendingResumeRef = useRef<string | null>(null);

  // Auto-detect best natural browser voice for fallback TTS
  useEffect(() => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;

    const pickBestVoice = () => {
      const voices = window.speechSynthesis.getVoices();
      if (!voices.length) return;

      const priorityKeywords = [
        "Google US English",
        "Natural",
        "Neural",
        "Jenny",
        "Aria",
        "Guy",
        "Samantha",
        "Ava",
        "Serena",
        "Google UK English Female",
      ];

      for (const kw of priorityKeywords) {
        const found = voices.find(
          (v) => v.name.toLowerCase().includes(kw.toLowerCase()) && v.lang.startsWith("en")
        );
        if (found) {
          selectedVoiceRef.current = found;
          return;
        }
      }

      const nonRobotic = voices.find(
        (v) =>
          v.lang.startsWith("en") &&
          !v.name.toLowerCase().includes("desktop") &&
          !v.name.toLowerCase().includes("david")
      );
      selectedVoiceRef.current = nonRobotic ?? voices.find((v) => v.lang.startsWith("en")) ?? null;
    };

    pickBestVoice();
    window.speechSynthesis.onvoiceschanged = pickBestVoice;
  }, []);

  const clearSocketTimers = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (pingIntervalRef.current) {
      clearInterval(pingIntervalRef.current);
      pingIntervalRef.current = null;
    }
    if (pongTimeoutRef.current) {
      clearTimeout(pongTimeoutRef.current);
      pongTimeoutRef.current = null;
    }
    if (wakingTimerRef.current) {
      clearTimeout(wakingTimerRef.current);
      wakingTimerRef.current = null;
    }
  }, []);

  const playPcm16Chunk = useCallback(async (data: ArrayBuffer | Blob) => {
    let playCtx = playbackCtxRef.current;
    if (!playCtx || playCtx.state === "closed") {
      playCtx = new AudioContext();
      playbackCtxRef.current = playCtx;
    }
    if (playCtx.state === "suspended") {
      try {
        await playCtx.resume();
      } catch {
        /* ignore resume rejection outside gesture */
      }
    }

    const arrayBuffer = data instanceof Blob ? await data.arrayBuffer() : data;
    const int16 = new Int16Array(arrayBuffer);
    const float32 = new Float32Array(int16.length);

    for (let i = 0; i < int16.length; i++) {
      float32[i] = int16[i] / 32768.0;
    }

    const audioBuffer = playCtx.createBuffer(1, float32.length, 16000);
    audioBuffer.getChannelData(0).set(float32);

    const source = playCtx.createBufferSource();
    activeSourcesRef.current.add(source);
    source.onended = () => {
      activeSourcesRef.current.delete(source);
    };
    source.buffer = audioBuffer;
    source.connect(playCtx.destination);

    const startTime = Math.max(playCtx.currentTime, nextPlayTimeRef.current);
    source.start(startTime);
    nextPlayTimeRef.current = startTime + audioBuffer.duration;
  }, []);

  const stopAllPcm = useCallback(() => {
    for (const source of activeSourcesRef.current) {
      try {
        source.stop();
      } catch {
        /* already stopped */
      }
    }
    activeSourcesRef.current.clear();
    nextPlayTimeRef.current = 0;
  }, []);

  const playNextSentence = useCallback(() => {
    if (speechQueueRef.current.length === 0) {
      isPlayingRef.current = false;
      return;
    }

    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;

    if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
      window.speechSynthesis.cancel();
      setTimeout(() => playNextSentence(), 150);
      return;
    }
    if (window.speechSynthesis.paused) {
      window.speechSynthesis.resume();
    }

    isPlayingRef.current = true;
    const nextText = speechQueueRef.current.shift()!;
    const utterance = new SpeechSynthesisUtterance(nextText);
    if (selectedVoiceRef.current) {
      utterance.voice = selectedVoiceRef.current;
    }
    utterance.rate = 1.05;
    utterance.pitch = 1.0;
    utterance.volume = 1.0;

    utterance.onend = () => {
      isPlayingRef.current = false;
      setTimeout(() => playNextSentence(), 80);
    };

    utterance.onerror = () => {
      isPlayingRef.current = false;
      setTimeout(() => playNextSentence(), 150);
    };

    window.speechSynthesis.speak(utterance);
  }, []);

  const queueSentence = useCallback(
    (text: string) => {
      if (!text.trim()) return;
      speechQueueRef.current.push(text);
      if (!isPlayingRef.current) {
        playNextSentence();
      }
    },
    [playNextSentence]
  );

  const handleMessage = useCallback(
    (raw: string) => {
      const parsed = parseServerMessage(raw);
      if (!parsed.success) return;
      const msg: ServerMessage = parsed.data;

      if (msg.type === "pong") {
        if (pongTimeoutRef.current) {
          clearTimeout(pongTimeoutRef.current);
          pongTimeoutRef.current = null;
        }
        return;
      }

      if (msg.type === "state") {
        setAssistantState(msg.state);
        assistantStateRef.current = msg.state;
      }

      if (msg.type === "transcript.partial") {
        const text = msg.text;
        const id = userPartialIdRef.current ?? crypto.randomUUID();
        userPartialIdRef.current = id;
        setTranscripts((prev) => {
          const idx = prev.findIndex((e) => e.id === id && e.role === "user");
          if (idx >= 0) {
            const next = [...prev];
            next[idx] = { id, role: "user", text, isFinal: false };
            return next;
          }
          return [...prev, { id, role: "user", text, isFinal: false }];
        });
      }

      if (msg.type === "transcript.final") {
        const text = msg.text;
        const id = userPartialIdRef.current ?? crypto.randomUUID();
        userPartialIdRef.current = null;
        setTranscripts((prev) => {
          const idx = prev.findIndex((e) => e.id === id && e.role === "user");
          if (idx >= 0) {
            const next = [...prev];
            next[idx] = { id, role: "user", text, isFinal: true };
            return next;
          }
          return [...prev, { id, role: "user", text, isFinal: true }];
        });
      }

      if (msg.type === "assistant.tool") {
        setToolEventVersion((v) => v + 1);
        setTranscripts((prev) => [
          ...prev,
          {
            id: `tool-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            role: "tool",
            text: msg.result,
            isFinal: true,
            toolCall: { name: msg.tool, args: msg.args, result: msg.result },
          },
        ]);
      }

      if (msg.type === "assistant.partial") {
        const text = msg.text;
        const id = assistantPartialIdRef.current ?? crypto.randomUUID();
        assistantPartialIdRef.current = id;
        setTranscripts((prev) => {
          const idx = prev.findIndex((e) => e.id === id && e.role === "assistant");
          if (idx >= 0) {
            const next = [...prev];
            next[idx] = { id, role: "assistant", text, isFinal: false };
            return next;
          }
          return [...prev, { id, role: "assistant", text, isFinal: false }];
        });
      }

      if (msg.type === "assistant.final") {
        const text = msg.text;
        const id = assistantPartialIdRef.current ?? crypto.randomUUID();
        assistantPartialIdRef.current = null;
        setTranscripts((prev) => {
          const idx = prev.findIndex((e) => e.id === id && e.role === "assistant");
          if (idx >= 0) {
            const next = [...prev];
            next[idx] = { id, role: "assistant", text, isFinal: true };
            return next;
          }
          return [...prev, { id, role: "assistant", text, isFinal: true }];
        });
      }

      if (msg.type === "assistant.sentence") {
        pcmMutedRef.current = false;
        if (msg.provider) {
          setActiveTtsProvider(msg.provider);
        } else {
          setActiveTtsProvider(msg.audio === "browser" ? "browser" : "cartesia");
        }
        if (msg.audio === "pcm") {
          if (speechCancelledTurnRef.current !== msg.turnId) {
            speechCancelledTurnRef.current = msg.turnId;
            speechQueueRef.current = [];
            isPlayingRef.current = false;
            window.speechSynthesis.cancel();
          }
        } else {
          queueSentence(msg.text);
        }
      }

      if (msg.type === "metrics") {
        setMetrics((prev) => ({
          turnId: msg.turnId,
          ttfaMs: msg.ttfaMs ?? (prev?.turnId === msg.turnId ? prev.ttfaMs : null),
          llmFirstTokenMs:
            msg.llmFirstTokenMs ?? (prev?.turnId === msg.turnId ? prev.llmFirstTokenMs : null),
          sentence1Ms: msg.sentence1Ms ?? (prev?.turnId === msg.turnId ? prev.sentence1Ms : null),
          totalLlmMs: msg.totalLlmMs ?? (prev?.turnId === msg.turnId ? prev.totalLlmMs : null),
        }));
      }

      if (msg.type === "audio.turn") {
        pcmTurnIdRef.current = msg.turnId;
        pcmMutedRef.current = false;
        if (msg.provider) {
          setActiveTtsProvider(msg.provider);
        }
      }

      if (msg.type === "interrupted") {
        speechQueueRef.current = [];
        isPlayingRef.current = false;
        nextPlayTimeRef.current = 0;
        window.speechSynthesis.cancel();
        stopAllPcm();
        speechCancelledTurnRef.current = null;
        pcmMutedRef.current = true;

        setTranscripts((prev) => {
          const copy = [...prev];
          const lastAssistant = [...copy].reverse().find((e) => e.role === "assistant");
          if (lastAssistant) {
            lastAssistant.interrupted = true;
          }
          return copy;
        });
      }

      if (msg.type === "error") {
        setErrorInfo({
          message: msg.message ?? `Server error: ${msg.code}`,
          retryable: msg.retryable,
          code: msg.code,
        });
      }
    },
    [queueSentence, stopAllPcm]
  );

  const unlockPlaybackAudio = useCallback(async () => {
    try {
      let playCtx = playbackCtxRef.current;
      if (!playCtx || playCtx.state === "closed") {
        playCtx = new AudioContext();
        playbackCtxRef.current = playCtx;
      }
      if (playCtx.state === "suspended") await playCtx.resume();

      const silentBuf = playCtx.createBuffer(1, 1, playCtx.sampleRate);
      const silentSrc = playCtx.createBufferSource();
      silentSrc.buffer = silentBuf;
      silentSrc.connect(playCtx.destination);
      silentSrc.start();
    } catch {
      /* ignore autoplay unlock errors */
    }

    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        const unlock = new SpeechSynthesisUtterance(" ");
        unlock.volume = 0;
        window.speechSynthesis.speak(unlock);
      } catch {
        /* ignore */
      }
    }
  }, []);

  const stopMicAndAudio = useCallback(() => {
    workletRef.current?.disconnect();
    workletRef.current = null;
    captureCtxRef.current?.close();
    captureCtxRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    speechQueueRef.current = [];
    isPlayingRef.current = false;
    nextPlayTimeRef.current = 0;
    setMicLevel(0);
    if (typeof window !== "undefined" && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
    stopAllPcm();
    speechCancelledTurnRef.current = null;
    setIsConnecting(false);
    setIsListening(false);
  }, [stopAllPcm]);

  const scheduleReconnectRef = useRef<() => void>(() => {});

  const ensureSocket = useCallback(async (): Promise<WebSocket> => {
    const existing = wsRef.current;
    if (existing && existing.readyState === WebSocket.OPEN) {
      return existing;
    }
    if (connectPromiseRef.current) {
      return connectPromiseRef.current;
    }

    intentionalCloseRef.current = false;
    setConnectionStatus((prev) => (prev === "reconnecting" ? "reconnecting" : "connecting"));

    if (wakingTimerRef.current) clearTimeout(wakingTimerRef.current);
    wakingTimerRef.current = setTimeout(() => {
      setConnectionStatus((prev) =>
        prev === "connecting" || prev === "reconnecting" ? "waking_server" : prev
      );
    }, 3000);

    const promise = (async () => {
      const serverBase = getServerBaseUrl();
      let tokenParam = "";
      try {
        const resumeId = pendingResumeRef.current;
        const tokenPath = resumeId
          ? `/api/auth/token?resumeSessionId=${encodeURIComponent(resumeId)}`
          : "/api/auth/token";
        const res = await fetch(`${serverBase}${tokenPath}`, { credentials: "include" });
        if (res.ok) {
          const data = (await res.json()) as { token?: string };
          if (data?.token) {
            tokenParam = `?token=${encodeURIComponent(data.token)}`;
          }
        }
      } catch {
        // Server may be unreachable or waking; WS attempt below will report if offline
      }

      const ws = new WebSocket(`${getWsUrl()}${tokenParam}`);
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      ws.onmessage = (e: MessageEvent) => {
        if (typeof e.data === "string") {
          handleMessage(e.data);
        } else if (e.data instanceof ArrayBuffer || e.data instanceof Blob) {
          if (pcmMutedRef.current) return;
          if (isPlayingRef.current || speechQueueRef.current.length > 0) {
            speechQueueRef.current = [];
            isPlayingRef.current = false;
            window.speechSynthesis.cancel();
          }
          void playPcm16Chunk(e.data);
        }
      };

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const onOpen = () => {
          settled = true;
          if (wakingTimerRef.current) {
            clearTimeout(wakingTimerRef.current);
            wakingTimerRef.current = null;
          }
          reconnectAttemptsRef.current = 0;
          setConnectionStatus("connected");
          setErrorInfo(null);

          if (pingIntervalRef.current) clearInterval(pingIntervalRef.current);
          pingIntervalRef.current = setInterval(() => {
            if (ws.readyState !== WebSocket.OPEN) return;
            ws.send(JSON.stringify({ type: "ping" }));
            if (pongTimeoutRef.current) clearTimeout(pongTimeoutRef.current);
            pongTimeoutRef.current = setTimeout(() => {
              ws.close(4000, "Heartbeat timeout");
            }, 10_000);
          }, 25_000);

          resolve();
        };

        const onErr = () => {
          if (!settled) {
            settled = true;
            reject(new Error("WebSocket connection failed. Is the server running?"));
          } else {
            setIsConnecting(false);
            setConnectionStatus("error");
            setErrorInfo({
              message: "Lost connection to the voice server.",
              retryable: true,
              code: "connection_lost",
            });
          }
        };

        const onClose = (event: CloseEvent) => {
          connectPromiseRef.current = null;
          clearSocketTimers();
          if (!settled) {
            settled = true;
            reject(new Error(event.reason || "WebSocket closed before connecting."));
            return;
          }
          setIsConnecting(false);
          setIsListening(false);
          setAssistantState("idle");
          assistantStateRef.current = "idle";

          if (!intentionalCloseRef.current && event.code !== 1008) {
            scheduleReconnectRef.current();
          } else {
            setConnectionStatus("disconnected");
          }
        };

        ws.addEventListener("open", onOpen, { once: true });
        ws.addEventListener("error", onErr);
        ws.addEventListener("close", onClose);
      });

      return ws;
    })();

    connectPromiseRef.current = promise;
    try {
      return await promise;
    } catch (err) {
      if (wakingTimerRef.current) {
        clearTimeout(wakingTimerRef.current);
        wakingTimerRef.current = null;
      }
      connectPromiseRef.current = null;
      if (wsRef.current?.readyState !== WebSocket.OPEN) {
        wsRef.current = null;
      }
      setConnectionStatus("error");
      throw err;
    }
  }, [clearSocketTimers, handleMessage, playPcm16Chunk]);

  scheduleReconnectRef.current = () => {
    if (intentionalCloseRef.current) return;
    const attempt = reconnectAttemptsRef.current;
    if (attempt >= 4) {
      setConnectionStatus("error");
      setErrorInfo({
        message: "Unable to reconnect to the voice server. Click Retry to try again.",
        retryable: true,
        code: "reconnect_failed",
      });
      return;
    }

    const delayMs = Math.min(8000, 750 * 2 ** attempt);
    reconnectAttemptsRef.current = attempt + 1;
    setConnectionStatus("reconnecting");
    reconnectTimerRef.current = setTimeout(() => {
      void ensureSocket().catch(() => {
        scheduleReconnectRef.current();
      });
    }, delayMs);
  };

  const cleanup = useCallback(() => {
    intentionalCloseRef.current = true;
    clearSocketTimers();
    connectPromiseRef.current = null;
    wsRef.current?.close();
    wsRef.current = null;
    playbackCtxRef.current?.close();
    playbackCtxRef.current = null;
    userPartialIdRef.current = null;
    assistantPartialIdRef.current = null;
    stopMicAndAudio();
    pcmMutedRef.current = false;
    pcmTurnIdRef.current = null;
    setIsTextSending(false);
    setAssistantState("idle");
    assistantStateRef.current = "idle";
    setConnectionStatus("disconnected");
  }, [clearSocketTimers, stopMicAndAudio]);

  const start = useCallback(async () => {
    setErrorInfo(null);
    setIsConnecting(true);

    void unlockPlaybackAudio();
    try {
      let capCtx = captureCtxRef.current;
      if (!capCtx || capCtx.state === "closed") {
        capCtx = new AudioContext({ sampleRate: 16000 });
        captureCtxRef.current = capCtx;
      }
      if (capCtx.state === "suspended") await capCtx.resume();
    } catch {
      /* continue; checked below */
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
    } catch (err) {
      setIsConnecting(false);
      setErrorInfo({ message: formatMicError(err), retryable: true, code: "mic_error" });
      return;
    }
    streamRef.current = stream;

    try {
      const ws = await ensureSocket();
      setIsConnecting(false);
      pcmMutedRef.current = false;
      const startPayload: Record<string, string> = {
        type: "start",
        sessionId: crypto.randomUUID(),
      };
      if (pendingResumeRef.current) {
        startPayload.resumeSessionId = pendingResumeRef.current;
      }
      ws.send(JSON.stringify(startPayload));

      let ctx = captureCtxRef.current;
      if (!ctx || ctx.state === "closed") {
        ctx = new AudioContext({ sampleRate: 16000 });
        captureCtxRef.current = ctx;
      }
      if (ctx.state === "suspended") {
        try {
          await ctx.resume();
        } catch {
          /* ignore */
        }
      }

      try {
        await ctx.audioWorklet.addModule("/audio-processor.worklet.js");
      } catch (err) {
        setErrorInfo({
          message: `AudioWorklet failed to load (${err instanceof Error ? err.message : "unsupported browser"}).`,
          retryable: false,
        });
        stopMicAndAudio();
        return;
      }

      const source = ctx.createMediaStreamSource(stream);
      const worklet = new AudioWorkletNode(ctx, "audio-processor");
      workletRef.current = worklet;

      worklet.port.onmessage = (e: MessageEvent<{ pcm16: ArrayBuffer }>) => {
        const samples = new Int16Array(e.data.pcm16);
        let sumSq = 0;
        for (let i = 0; i < samples.length; i += 4) {
          const norm = samples[i] / 32768;
          sumSq += norm * norm;
        }
        const rms = Math.min(1, Math.sqrt(sumSq / Math.max(1, samples.length / 4)) * 4);
        setMicLevel(rms);

        if (ws.readyState === WebSocket.OPEN) {
          const isAssistantSpeaking =
            isPlayingRef.current ||
            activeSourcesRef.current.size > 0 ||
            assistantStateRef.current === "speaking" ||
            (typeof window !== "undefined" && Boolean(window.speechSynthesis?.speaking));

          if (!headphonesModeRef.current && isAssistantSpeaking) {
            return;
          }

          ws.send(e.data.pcm16);
        }
      };

      source.connect(worklet);
      setIsListening(true);
    } catch (err) {
      setIsConnecting(false);
      setErrorInfo({
        message: err instanceof Error ? err.message : "WebSocket connection failed. Is the server running?",
        retryable: true,
      });
      stopMicAndAudio();
    }
  }, [ensureSocket, stopMicAndAudio, unlockPlaybackAudio]);

  const sendText = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text) return;

      setErrorInfo(null);
      void unlockPlaybackAudio();
      pcmMutedRef.current = false;
      setIsTextSending(true);

      try {
        const ws = await ensureSocket();
        ws.send(JSON.stringify({ type: "user.text", text }));
      } catch (err) {
        setErrorInfo({
          message: err instanceof Error ? err.message : "Failed to send message",
          retryable: true,
        });
      } finally {
        setIsTextSending(false);
      }
    },
    [ensureSocket, unlockPlaybackAudio]
  );

  const stop = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "stop" }));
    }
    stopMicAndAudio();
    setAssistantState("idle");
    assistantStateRef.current = "idle";
  }, [stopMicAndAudio]);

  const interrupt = useCallback(() => {
    speechQueueRef.current = [];
    isPlayingRef.current = false;
    nextPlayTimeRef.current = 0;
    if (typeof window !== "undefined" && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
    stopAllPcm();
    pcmMutedRef.current = true;
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "stop" }));
      if (streamRef.current) {
        setTimeout(() => {
          if (wsRef.current?.readyState === WebSocket.OPEN) {
            wsRef.current.send(JSON.stringify({ type: "start", sessionId: crypto.randomUUID() }));
          }
        }, 150);
      }
    }
  }, [stopAllPcm]);

  const resetSession = useCallback(() => {
    cleanup();
    pendingResumeRef.current = null;
    setTranscripts([]);
    setMetrics(null);
    setErrorInfo(null);
    setActiveTtsProvider(null);
  }, [cleanup]);

  /**
   * Loads a past conversation for resuming: renders its transcripts now and
   * binds the next connection to that session so the server seeds LLM
   * history from the persisted record.
   */
  const queueResume = useCallback((sessionId: string, entries: TranscriptEntry[]) => {
    pendingResumeRef.current = sessionId;
    setTranscripts(entries);
  }, []);

  const retryConnect = useCallback(async () => {
    setErrorInfo(null);
    reconnectAttemptsRef.current = 0;
    try {
      await ensureSocket();
    } catch (err) {
      setErrorInfo({
        message: err instanceof Error ? err.message : "Connection failed",
        retryable: true,
      });
    }
  }, [ensureSocket]);

  useEffect(() => {
    return () => {
      cleanup();
    };
  }, [cleanup]);

  return {
    isListening,
    isConnecting,
    isTextSending,
    connectionStatus,
    assistantState,
    transcripts,
    metrics,
    activeTtsProvider,
    error: errorInfo?.message ?? null,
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
  };
}
