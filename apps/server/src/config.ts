import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/**
 * Centralized, validated server configuration.
 *
 * Production contract — there are NO default values in code:
 *  - Every variable is either required (the process fails fast at startup
 *    with a clear list of missing/invalid variables) or explicitly optional
 *    (an absent optional variable disables that integration; no fallback
 *    value is ever invented).
 *  - `process.env` is read only in this module. All other server code must
 *    consume `getConfig()` / injected config seams (e.g. session deps).
 *  - `.env` files are loaded here (repo-root `.env`, then `apps/server/.env`)
 *    so import order cannot matter. Real process/container environment
 *    always wins: dotenv never overrides already-set variables.
 */

export type LlmProviderName = "groq" | "openai";
export type TtsProviderSetting = "auto" | "cartesia" | "elevenlabs" | "browser";
export type TtsStreamingMode = "sentence" | "buffered";

export interface LlmProviderConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export interface CartesiaConfig {
  apiKey: string;
  voiceId: string;
  modelId: string;
}

export interface ElevenLabsConfig {
  apiKey: string;
  voiceId: string;
  modelId: string;
}

export interface ServerConfig {
  nodeEnv: "development" | "test" | "production";
  port: number;
  host: string;
  logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace";
  logFilePath: string;
  allowedOrigins: string[];
  jwtSecret: string;
  requireAuth: boolean;
  databaseUrl: string;
  redisUrl: string;
  deepgramApiKey: string;
  asrModel: string;
  asrLanguage: string;
  asrEndpointingMs: number;
  asrConnectTimeoutMs: number;
  llmProvider: LlmProviderName;
  groq: LlmProviderConfig | undefined;
  openai: LlmProviderConfig | undefined;
  llmRequestTimeoutMs: number;
  toolRequestTimeoutMs: number;
  ttsProvider: TtsProviderSetting;
  cartesia: CartesiaConfig | undefined;
  elevenLabs: ElevenLabsConfig | undefined;
  ttsConnectTimeoutMs: number;
  ttsResponseTimeoutMs: number;
  ttsStreamingMode: TtsStreamingMode;
  dataRetentionDays: number;
  sentryDsn: string | undefined;
  mcpServerUrls: string[];
}

const requiredString = z.string().trim().min(1);

/** Optional integration variable: empty/blank means "not configured". */
const optionalTrimmedString = z.preprocess((value) => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}, z.string().trim().min(1).optional());

const timeoutMs = z.coerce.number().int().min(1_000).max(120_000);

const urlList = z
  .string()
  .transform((value) =>
    value
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  )
  .pipe(z.array(z.string().url()).nonempty());

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]),
  PORT: z.coerce.number().int().min(1).max(65_535),
  HOST: requiredString,
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]),
  LOG_FILE_PATH: requiredString,
  ALLOWED_ORIGINS: urlList,
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  REQUIRE_AUTH: z.enum(["true", "false"]),
  DATABASE_URL: z
    .string()
    .url()
    .refine((value) => value.startsWith("postgresql://") || value.startsWith("postgres://"), {
      message: "DATABASE_URL must use postgres:// or postgresql://",
    }),
  REDIS_URL: z
    .string()
    .url()
    .refine((value) => value.startsWith("redis://") || value.startsWith("rediss://"), {
      message: "REDIS_URL must use redis:// or rediss://",
    }),
  DEEPGRAM_API_KEY: requiredString,
  ASR_MODEL: requiredString,
  ASR_LANGUAGE: requiredString,
  ASR_ENDPOINTING_MS: z.coerce.number().int().min(100).max(2_000),
  ASR_CONNECT_TIMEOUT_MS: timeoutMs,
  LLM_PROVIDER: z.enum(["groq", "openai"]),
  GROQ_API_KEY: optionalTrimmedString,
  GROQ_BASE_URL: optionalTrimmedString.pipe(z.string().url().optional()).optional(),
  GROQ_MODEL: optionalTrimmedString,
  OPENAI_API_KEY: optionalTrimmedString,
  OPENAI_BASE_URL: optionalTrimmedString.pipe(z.string().url().optional()).optional(),
  OPENAI_MODEL: optionalTrimmedString,
  LLM_REQUEST_TIMEOUT_MS: timeoutMs,
  TOOL_REQUEST_TIMEOUT_MS: timeoutMs,
  TTS_PROVIDER: z.enum(["auto", "cartesia", "elevenlabs", "browser"]),
  CARTESIA_API_KEY: optionalTrimmedString,
  CARTESIA_VOICE_ID: optionalTrimmedString,
  CARTESIA_MODEL_ID: optionalTrimmedString,
  ELEVENLABS_API_KEY: optionalTrimmedString,
  ELEVENLABS_VOICE_ID: optionalTrimmedString,
  ELEVENLABS_MODEL_ID: optionalTrimmedString,
  TTS_CONNECT_TIMEOUT_MS: timeoutMs,
  TTS_RESPONSE_TIMEOUT_MS: timeoutMs,
  TTS_STREAMING_MODE: z.enum(["sentence", "buffered"]),
  DATA_RETENTION_DAYS: z.coerce.number().int().min(1).max(3_650),
  SENTRY_DSN: optionalTrimmedString.pipe(z.string().url().optional()).optional(),
  MCP_SERVER_URLS: z.preprocess((value) => {
    if (typeof value !== "string" || value.trim().length === 0) return undefined;
    return value;
  }, z.string().transform((value) => value.split(",").map((entry) => entry.trim()).filter(Boolean)).pipe(z.array(z.string().url())).optional()),
});

type RawEnv = z.infer<typeof EnvSchema>;

function completeLlmProvider(
  apiKey: string | undefined,
  baseUrl: string | undefined,
  model: string | undefined,
): LlmProviderConfig | undefined {
  if (apiKey === undefined || baseUrl === undefined || model === undefined) return undefined;
  return { apiKey, baseUrl: baseUrl.replace(/\/$/, ""), model };
}

function completeCartesia(
  apiKey: string | undefined,
  voiceId: string | undefined,
  modelId: string | undefined,
): CartesiaConfig | undefined {
  if (apiKey === undefined || voiceId === undefined || modelId === undefined) return undefined;
  return { apiKey, voiceId, modelId };
}

function completeElevenLabs(
  apiKey: string | undefined,
  voiceId: string | undefined,
  modelId: string | undefined,
): ElevenLabsConfig | undefined {
  if (apiKey === undefined || voiceId === undefined || modelId === undefined) return undefined;
  return { apiKey, voiceId, modelId };
}

export class ConfigError extends Error {
  public readonly issues: string[];

  constructor(issues: string[]) {
    super(
      `Invalid server configuration (${issues.length} issue${issues.length === 1 ? "" : "s"}):\n` +
        issues.map((issue) => `  - ${issue}`).join("\n") +
        "\nSet every required variable (see .env.example). No defaults are applied.",
    );
    this.name = "ConfigError";
    this.issues = issues;
  }
}

/**
 * Pure validation of an env record. Exported for tests; production code must
 * use `getConfig()`.
 */
export function parseConfig(env: Record<string, string | undefined>): ServerConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map(
        (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
      ),
    );
  }

  const raw: RawEnv = parsed.data;
  const groq = completeLlmProvider(raw.GROQ_API_KEY, raw.GROQ_BASE_URL, raw.GROQ_MODEL);
  const openai = completeLlmProvider(raw.OPENAI_API_KEY, raw.OPENAI_BASE_URL, raw.OPENAI_MODEL);
  const cartesia = completeCartesia(raw.CARTESIA_API_KEY, raw.CARTESIA_VOICE_ID, raw.CARTESIA_MODEL_ID);
  const elevenLabs = completeElevenLabs(
    raw.ELEVENLABS_API_KEY,
    raw.ELEVENLABS_VOICE_ID,
    raw.ELEVENLABS_MODEL_ID,
  );

  const issues: string[] = [];
  if (raw.NODE_ENV === "production" && raw.REQUIRE_AUTH !== "true") {
    issues.push('REQUIRE_AUTH: must be "true" when NODE_ENV=production');
  }
  if (raw.LLM_PROVIDER === "groq" && groq === undefined) {
    issues.push(
      "LLM_PROVIDER=groq requires GROQ_API_KEY, GROQ_BASE_URL and GROQ_MODEL to all be set",
    );
  }
  if (raw.LLM_PROVIDER === "openai" && openai === undefined) {
    issues.push(
      "LLM_PROVIDER=openai requires OPENAI_API_KEY, OPENAI_BASE_URL and OPENAI_MODEL to all be set",
    );
  }
  if (raw.TTS_PROVIDER === "cartesia" && cartesia === undefined) {
    issues.push(
      "TTS_PROVIDER=cartesia requires CARTESIA_API_KEY, CARTESIA_VOICE_ID and CARTESIA_MODEL_ID to all be set",
    );
  }
  if (raw.TTS_PROVIDER === "elevenlabs" && elevenLabs === undefined) {
    issues.push(
      "TTS_PROVIDER=elevenlabs requires ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID and ELEVENLABS_MODEL_ID to all be set",
    );
  }
  if (raw.TTS_PROVIDER === "auto" && cartesia === undefined && elevenLabs === undefined) {
    issues.push(
      "TTS_PROVIDER=auto requires a complete Cartesia config (CARTESIA_API_KEY, CARTESIA_VOICE_ID, CARTESIA_MODEL_ID) or a complete ElevenLabs config (ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID, ELEVENLABS_MODEL_ID)",
    );
  }
  if (issues.length > 0) throw new ConfigError(issues);

  return {
    nodeEnv: raw.NODE_ENV,
    port: raw.PORT,
    host: raw.HOST,
    logLevel: raw.LOG_LEVEL,
    logFilePath: raw.LOG_FILE_PATH,
    allowedOrigins: raw.ALLOWED_ORIGINS,
    jwtSecret: raw.JWT_SECRET,
    requireAuth: raw.REQUIRE_AUTH === "true",
    databaseUrl: raw.DATABASE_URL,
    redisUrl: raw.REDIS_URL,
    deepgramApiKey: raw.DEEPGRAM_API_KEY,
    asrModel: raw.ASR_MODEL,
    asrLanguage: raw.ASR_LANGUAGE,
    asrEndpointingMs: raw.ASR_ENDPOINTING_MS,
    asrConnectTimeoutMs: raw.ASR_CONNECT_TIMEOUT_MS,
    llmProvider: raw.LLM_PROVIDER,
    groq,
    openai,
    llmRequestTimeoutMs: raw.LLM_REQUEST_TIMEOUT_MS,
    toolRequestTimeoutMs: raw.TOOL_REQUEST_TIMEOUT_MS,
    ttsProvider: raw.TTS_PROVIDER,
    cartesia,
    elevenLabs,
    ttsConnectTimeoutMs: raw.TTS_CONNECT_TIMEOUT_MS,
    ttsResponseTimeoutMs: raw.TTS_RESPONSE_TIMEOUT_MS,
    ttsStreamingMode: raw.TTS_STREAMING_MODE,
    dataRetentionDays: raw.DATA_RETENTION_DAYS,
    sentryDsn: raw.SENTRY_DSN,
    mcpServerUrls: raw.MCP_SERVER_URLS ?? [],
  };
}

let envFilesLoaded = false;

function loadEnvFiles(): void {
  if (envFilesLoaded) return;
  envFilesLoaded = true;

  const here = path.dirname(fileURLToPath(import.meta.url));
  // `here` is apps/server/src (tsx/dev) or apps/server/dist (build); in both
  // layouts the repo root is three levels up and the server dir is one up.
  // Layering: real process/container env wins, then apps/server/.env, then
  // the repo-root .env. Blank entries are skipped so a placeholder blank in
  // one file can never shadow a real value in another layer.
  const candidates = [
    path.resolve(here, "../.env"),
    path.resolve(here, "../../../.env"),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const parsed = dotenv.parse(fs.readFileSync(candidate));
    for (const [key, value] of Object.entries(parsed)) {
      if (value.trim().length === 0) continue;
      const existing = process.env[key];
      if (existing === undefined || existing.trim().length === 0) {
        process.env[key] = value;
      }
    }
  }
}

let cachedConfig: ServerConfig | null = null;

/** Parse-once accessor. Throws ConfigError if configuration is incomplete. */
export function getConfig(): ServerConfig {
  if (cachedConfig === null) {
    loadEnvFiles();
    cachedConfig = parseConfig(process.env);
  }
  return cachedConfig;
}
