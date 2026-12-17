import { createClient, LiveTranscriptionEvents } from "@deepgram/sdk";
import type { Logger } from "pino";
import { getConfig } from "../config.js";

export interface ASRCallbacks {
  onPartial: (text: string) => void;
  onFinal: (text: string) => void;
  onError: (err: Error) => void;
  onClose: () => void;
}

export interface ASRHandle {
  /** Send a raw PCM-16 audio chunk to Deepgram. */
  send: (data: Buffer | ArrayBuffer) => void;
  /** Gracefully close the Deepgram connection. */
  close: () => void;
}

/** Bound pre-open audio queue (~1.5s of 20ms frames) to prevent unbounded memory growth. */
const MAX_ASR_QUEUE_CHUNKS = 75;

/**
 * Opens a Deepgram live-transcription connection and wires up the callbacks.
 * Audio format expected: mono PCM-16, 16 kHz.
 */
export function createDeepgramASR(
  apiKey: string,
  callbacks: ASRCallbacks,
  log: Logger
): ASRHandle {
  const config = getConfig();
  const dg = createClient(apiKey);

  const conn = dg.listen.live({
    model: config.asrModel,
    language: config.asrLanguage,
    encoding: "linear16",
    sample_rate: 16000,
    channels: 1,
    interim_results: true,              // partial transcripts
    endpointing: config.asrEndpointingMs, // ms of silence before end-of-utterance
    utterance_end_ms: 1000,             // fire UtteranceEnd after speech silence
  });

  const queue: Array<Buffer | ArrayBuffer> = [];
  let ready = false;
  let closed = false;

  let accumulated = "";
  let fallbackTimer: NodeJS.Timeout | null = null;

  const clearFallbackTimer = () => {
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const flushUtterance = () => {
    clearFallbackTimer();
    if (closed) return;
    const finalUtterance = accumulated.trim();
    if (finalUtterance) {
      accumulated = "";
      callbacks.onFinal(finalUtterance);
    }
  };

  const connectTimeout = setTimeout(() => {
    if (ready || closed) return;
    closed = true;
    clearFallbackTimer();
    queue.length = 0;
    const error = new Error("Deepgram connection timed out");
    log.error("Deepgram connection timed out");
    callbacks.onError(error);
    try {
      conn.finish();
    } catch {
      /* ignore */
    }
  }, config.asrConnectTimeoutMs);

  conn.on(LiveTranscriptionEvents.Open, () => {
    clearTimeout(connectTimeout);
    if (closed) return;
    log.info("Deepgram connection open");
    ready = true;
    for (const chunk of queue) {
      conn.send(chunk as any);
    }
    queue.length = 0;
  });

  conn.on(LiveTranscriptionEvents.Transcript, (data: any) => {
    if (closed) return;
    const alt = data?.channel?.alternatives?.[0];
    const text: string = (alt?.transcript ?? "").trim();
    const isFinal = Boolean(data?.is_final);
    const speechFinal = Boolean(data?.speech_final);

    if (isFinal) {
      if (text) {
        accumulated = accumulated ? `${accumulated} ${text}` : text;
      }

      if (speechFinal) {
        flushUtterance();
      } else {
        if (accumulated) {
          callbacks.onPartial(accumulated);
        }
        clearFallbackTimer();
        fallbackTimer = setTimeout(() => {
          flushUtterance();
        }, 700);
      }
    } else if (text) {
      const livePartial = accumulated ? `${accumulated} ${text}` : text;
      callbacks.onPartial(livePartial);
    }
  });

  conn.on(LiveTranscriptionEvents.UtteranceEnd, () => {
    flushUtterance();
  });

  conn.on(LiveTranscriptionEvents.Error, (err) => {
    clearTimeout(connectTimeout);
    clearFallbackTimer();
    const error = err instanceof Error ? err : new Error("Deepgram connection failed");
    log.error({ errorName: error.name }, "Deepgram error");
    if (!closed) {
      callbacks.onError(error);
    }
  });

  conn.on(LiveTranscriptionEvents.Close, () => {
    clearTimeout(connectTimeout);
    clearFallbackTimer();
    queue.length = 0;
    log.info("Deepgram connection closed");
    if (!closed) {
      closed = true;
      callbacks.onClose();
    }
  });

  return {
    send(data) {
      if (closed) return;
      if (ready) {
        conn.send(data as any);
      } else {
        if (queue.length >= MAX_ASR_QUEUE_CHUNKS) {
          queue.shift();
        }
        queue.push(data);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(connectTimeout);
      clearFallbackTimer();
      queue.length = 0;
      accumulated = "";
      try {
        conn.finish();
      } catch {
        /* ignore */
      }
    },
  };
}
