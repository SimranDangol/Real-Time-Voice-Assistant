import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ConfigError, parseConfig } from "../config.js";

function validEnv(): Record<string, string> {
  return {
    NODE_ENV: "test",
    PORT: "8080",
    HOST: "127.0.0.1",
    LOG_LEVEL: "info",
    LOG_FILE_PATH: "./server.log",
    ALLOWED_ORIGINS: "http://localhost:3000,https://example.com",
    JWT_SECRET: "test-jwt-secret-at-least-32-characters!",
    REQUIRE_AUTH: "false",
    DATABASE_URL: "postgresql://user:pass@127.0.0.1:5432/db",
    REDIS_URL: "redis://127.0.0.1:6379",
    DEEPGRAM_API_KEY: "dg-test",
    ASR_MODEL: "nova-3",
    ASR_LANGUAGE: "en-US",
    ASR_ENDPOINTING_MS: "300",
    ASR_CONNECT_TIMEOUT_MS: "10000",
    LLM_PROVIDER: "groq",
    GROQ_API_KEY: "groq-test",
    GROQ_BASE_URL: "https://api.groq.com/openai/v1",
    GROQ_MODEL: "test-model",
    LLM_REQUEST_TIMEOUT_MS: "30000",
    TOOL_REQUEST_TIMEOUT_MS: "10000",
    TTS_PROVIDER: "browser",
    TTS_CONNECT_TIMEOUT_MS: "10000",
    TTS_RESPONSE_TIMEOUT_MS: "15000",
    TTS_STREAMING_MODE: "sentence",
    DATA_RETENTION_DAYS: "30",
  };
}

describe("parseConfig (no default env values)", () => {
  it("parses a complete environment into a typed config", () => {
    const config = parseConfig(validEnv());
    assert.equal(config.port, 8080);
    assert.equal(config.host, "127.0.0.1");
    assert.deepEqual(config.allowedOrigins, ["http://localhost:3000", "https://example.com"]);
    assert.equal(config.requireAuth, false);
    assert.equal(config.llmProvider, "groq");
    assert.equal(config.groq?.model, "test-model");
    assert.equal(config.sentryDsn, undefined);
    assert.deepEqual(config.mcpServerUrls, []);
  });

  it("fails fast listing every missing required variable", () => {
    assert.throws(
      () => parseConfig({}),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /NODE_ENV/);
        assert.match(err.message, /DATABASE_URL/);
        assert.match(err.message, /No defaults are applied/);
        return true;
      },
    );
  });

  it("rejects production without REQUIRE_AUTH=true", () => {
    const env = validEnv();
    env.NODE_ENV = "production";
    env.REQUIRE_AUTH = "false";
    assert.throws(() => parseConfig(env), /REQUIRE_AUTH.*production/);
  });

  it("rejects a selected LLM provider with an incomplete config trio", () => {
    const env = validEnv();
    delete env.GROQ_MODEL;
    assert.throws(() => parseConfig(env), /LLM_PROVIDER=groq requires/);
  });

  it("rejects TTS_PROVIDER=auto without any complete TTS provider config", () => {
    const env = validEnv();
    env.TTS_PROVIDER = "auto";
    assert.throws(() => parseConfig(env), /TTS_PROVIDER=auto requires/);
  });

  it("rejects a short JWT secret and out-of-range timeouts", () => {
    const shortSecret = validEnv();
    shortSecret.JWT_SECRET = "too-short";
    assert.throws(() => parseConfig(shortSecret), /JWT_SECRET/);

    const badTimeout = validEnv();
    badTimeout.LLM_REQUEST_TIMEOUT_MS = "10";
    assert.throws(() => parseConfig(badTimeout), /LLM_REQUEST_TIMEOUT_MS/);
  });
});
