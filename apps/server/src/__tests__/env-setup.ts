import os from "node:os";
import path from "node:path";

/**
 * Test environment fixtures — MUST be the first import in every test file.
 *
 * This module intentionally imports no application code: it only sets
 * dummy values for every required config variable (see ../config.ts) so
 * that when application modules are evaluated afterwards, validated config
 * parsing succeeds with test values. These are test fixtures, not
 * production defaults — production still fails fast without real values.
 * No network connections are made to DATABASE_URL/REDIS_URL in unit tests:
 * test-init.ts injects in-memory fakes explicitly.
 */
const testEnv: Record<string, string> = {
  NODE_ENV: "test",
  PORT: "8080",
  HOST: "127.0.0.1",
  LOG_LEVEL: "error",
  LOG_FILE_PATH: path.join(os.tmpdir(), "voice-assistant-test-server.log"),
  ALLOWED_ORIGINS: "http://localhost:3000",
  JWT_SECRET: "test-jwt-secret-at-least-32-characters!",
  REQUIRE_AUTH: "false",
  DATABASE_URL: "postgresql://test:test@127.0.0.1:5432/voiceassistant_test",
  REDIS_URL: "redis://127.0.0.1:6399",
  DEEPGRAM_API_KEY: "test-deepgram-key",
  ASR_MODEL: "nova-3",
  ASR_LANGUAGE: "en-US",
  ASR_ENDPOINTING_MS: "300",
  ASR_CONNECT_TIMEOUT_MS: "10000",
  LLM_PROVIDER: "groq",
  GROQ_API_KEY: "test-groq-key",
  GROQ_BASE_URL: "https://api.groq.com/openai/v1",
  GROQ_MODEL: "test-model",
  LLM_REQUEST_TIMEOUT_MS: "30000",
  TOOL_REQUEST_TIMEOUT_MS: "10000",
  TTS_PROVIDER: "browser",
  CARTESIA_API_KEY: "test-cartesia-key",
  CARTESIA_VOICE_ID: "test-cartesia-voice",
  CARTESIA_MODEL_ID: "test-cartesia-model",
  ELEVENLABS_API_KEY: "test-elevenlabs-key",
  ELEVENLABS_VOICE_ID: "test-elevenlabs-voice",
  ELEVENLABS_MODEL_ID: "test-elevenlabs-model",
  TTS_CONNECT_TIMEOUT_MS: "10000",
  TTS_RESPONSE_TIMEOUT_MS: "15000",
  TTS_STREAMING_MODE: "sentence",
  DATA_RETENTION_DAYS: "30",
};

for (const [key, value] of Object.entries(testEnv)) {
  process.env[key] = value;
}
// Optional integrations stay unset in tests unless a test enables them.
delete process.env.SENTRY_DSN;
delete process.env.MCP_SERVER_URLS;
delete process.env.OPENAI_API_KEY;
delete process.env.OPENAI_BASE_URL;
delete process.env.OPENAI_MODEL;
