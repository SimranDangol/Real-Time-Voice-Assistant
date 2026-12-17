export type ServerTtsProvider = "cartesia" | "elevenlabs";

export interface TtsCallbacks {
  onAudioChunk: (chunk: Buffer) => void;
  onError: (err: Error) => void;
  onDone: () => void;
  /** Fired when the provider socket closes unexpectedly (not via close()). */
  onDisconnect?: () => void;
}

export interface TtsHandle {
  sendText: (text: string, isLast?: boolean) => void;
  close: () => void;
}
