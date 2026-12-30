# Local Setup, Environment Variables & Testing

## Quick Start

```bash
# 1. Install dependencies
pnpm install

# 2. Configure environment
cp .env.example .env
# Fill in EVERY required value in .env — the server validates config at
# startup and fails fast listing anything missing. There are no defaults
# in code. Highlights:
#   DEEPGRAM_API_KEY    — deepgram.com (free $200 credit, no card)
#   LLM_PROVIDER + its trio (GROQ_* or OPENAI_*)
#   TTS_PROVIDER + its trio (CARTESIA_* or ELEVENLABS_*), or "browser"
#   JWT_SECRET          — openssl rand -hex 32 (minimum 32 characters)
#   DATABASE_URL / REDIS_URL / NEXT_PUBLIC_WS_URL
# Optional (blank = disabled): SENTRY_DSN, MCP_SERVER_URLS

# 3. Start infrastructure
docker compose up -d redis db

# 4. Apply database migrations
pnpm --dir apps/server db:deploy
# If you run Prisma manually, use the workspace binary (not `npx prisma@latest`):
#   pnpm --dir apps/server exec prisma migrate deploy --schema prisma/schema.prisma

# 5. Run unit tests
pnpm --dir apps/server test

# 6. Start backend
pnpm --dir apps/server dev

# 7. Start frontend (new terminal)
pnpm --dir apps/web dev

# 8. Open http://localhost:3000, create an account (/login), then use the mic
```

### One-command production start

```bash
docker compose up          # builds API image, applies migrations, starts redis + postgres + api
```

### Environment Variables

Configuration is centralized in `apps/server/src/config.ts` (Zod-validated, fail-fast at startup) and `apps/web/src/lib/env.ts`. **There are no default values in code** — every variable below must be set explicitly in `.env` (see `.env.example` for concrete examples), except the two marked optional. Provider groups are conditional: the selected provider's full trio (API key + base URL/model or voice/model IDs) must all be set.

| Variable | Required | Description |
|---|---|---|
| `NODE_ENV` | ✅ | `development` / `test` / `production` |
| `PORT` | ✅ | Server listen port (1–65535) |
| `HOST` | ✅ | Bind address, e.g. `0.0.0.0` |
| `LOG_LEVEL` | ✅ | `fatal`/`error`/`warn`/`info`/`debug`/`trace` |
| `LOG_FILE_PATH` | ✅ | Structured JSON log destination for latency reports |
| `ALLOWED_ORIGINS` | ✅ | Comma-separated CORS origins, e.g. `http://localhost:3000` |
| `JWT_SECRET` | ✅ | WebSocket auth token signing secret (min. 32 chars) |
| `REQUIRE_AUTH` | ✅ | `true`/`false`; must be `true` when `NODE_ENV=production` |
| `DATABASE_URL` | ✅ | Postgres connection string (Prisma) |
| `REDIS_URL` | ✅ | Redis connection string |
| `POSTGRES_PASSWORD` | ✅ (compose) | Postgres container password; compose fails fast without it |
| `DEEPGRAM_API_KEY` | ✅ | Deepgram streaming ASR |
| `ASR_MODEL` | ✅ | Deepgram model, e.g. `nova-3` |
| `ASR_LANGUAGE` | ✅ | ASR language, e.g. `en-US` |
| `ASR_ENDPOINTING_MS` | ✅ | Endpointing silence in ms (100–2000) |
| `ASR_CONNECT_TIMEOUT_MS` | ✅ | Deepgram WebSocket connection timeout |
| `LLM_PROVIDER` | ✅ | `groq` or `openai` |
| `GROQ_API_KEY` + `GROQ_BASE_URL` + `GROQ_MODEL` | ✅ if `LLM_PROVIDER=groq` | Groq LLM config |
| `OPENAI_API_KEY` + `OPENAI_BASE_URL` + `OPENAI_MODEL` | ✅ if `LLM_PROVIDER=openai` | OpenAI LLM config |
| `LLM_REQUEST_TIMEOUT_MS` | ✅ | LLM request timeout |
| `TOOL_REQUEST_TIMEOUT_MS` | ✅ | External tool request timeout |
| `TTS_PROVIDER` | ✅ | `auto` / `cartesia` / `elevenlabs` / `browser` |
| `CARTESIA_API_KEY` + `CARTESIA_VOICE_ID` + `CARTESIA_MODEL_ID` | ✅ if Cartesia selected (or `auto` without ElevenLabs) | Cartesia streaming TTS |
| `ELEVENLABS_API_KEY` + `ELEVENLABS_VOICE_ID` + `ELEVENLABS_MODEL_ID` | ✅ if ElevenLabs selected (or `auto` without Cartesia) | ElevenLabs streaming TTS |
| `TTS_CONNECT_TIMEOUT_MS` | ✅ | TTS WebSocket connection timeout |
| `TTS_RESPONSE_TIMEOUT_MS` | ✅ | TTS response timeout |
| `TTS_STREAMING_MODE` | ✅ | `sentence` for streaming; `buffered` for latency baseline runs |
| `DATA_RETENTION_DAYS` | ✅ | Days to retain completed sessions, transcripts, and turn metrics (1–3650) |
| `NEXT_PUBLIC_WS_URL` | ✅ | Browser WebSocket URL, e.g. `ws://127.0.0.1:8080/ws` (no localhost fallback in code) |
| `SENTRY_DSN` | ⬜ optional | Sentry error reporting; blank = disabled, request data is scrubbed |
| `MCP_SERVER_URLS` | ⬜ optional | External MCP server URLs, comma-separated; blank = none |

Completed sessions, transcripts, and turn metrics are persisted after disconnect; retention cleanup runs at startup and daily, controlled by `DATA_RETENTION_DAYS`. The API container applies Prisma migrations before starting. Application logs omit transcript text and tool arguments. Sentry is optional and its request data is scrubbed.

---

## Evaluation Scripts

```bash
# 1. Manifest WER and WAV format checks (does not verify speech content)
pnpm --dir eval wer
# or: tsx eval/wer.ts

# 2. Live ASR evaluation (requires genuine speech WAVs and DEEPGRAM_API_KEY in process env)
pnpm --dir eval wer:live
# Optionally save fresh live hypotheses:
pnpm --dir eval wer:live -- --save

# 3. Latency report — computes p50/p75/p95 percentiles from apps/server/server.log
pnpm --dir eval latency
# or: tsx eval/latency-report.ts

# Optional: Point to custom log or manifest files
tsx eval/latency-report.ts --log /path/to/server.log
tsx eval/wer.ts --manifest /path/to/manifest.json

# Synthetic parser fixtures only (not real recordings or performance data)
pnpm --dir eval generate:synthetic-audio
pnpm --dir eval generate:latency-fixture
```

---


## How to Test

A complete end-to-end test covers four layers: unit tests, integration smoke tests, manual voice testing, and observability.

### 1 — Unit Tests (automated, no mic needed)

```bash
pnpm --dir apps/server test
```

Expected output — **27 passing, 0 failing** across 13 suites:

| Suite | Tests | What it covers |
|---|---|---|
| Provider request timeouts & retries | 3 | HTTP retry logic, abort on timeout |
| Week 3: Barge-in & Turn Management | 3 | Turn IDs, barge-in history trim, spoken-sentence storage |
| Week 3: Short-Lived JWT Authentication | 2 | Token issue/verify, tamper rejection |
| Week 3: Voice Tools | 3 | `get_current_time`, `set_reminder`, `get_weather` with cache |
| Week 3: Rate Limiting & Cache | 2 | Sliding-window rate limit, TTL cache entries |
| Week 3: Prometheus Observability Metrics | 1 | Turn latency histogram |
| WebSocket Backpressure | 1 | Frame drop at high-water mark |
| WebSocket Text Input Protocol | 1 | `user.text` parsing, trim, and empty validation |
| MCP Tool Server & Client | 2 | Dynamic `listTools` discovery and `callTool` execution |
| SentenceChunker | 2 | Sentence boundary slicing, decimal/abbreviation preservation |
| Error normalization | 1 | Typed `AppError` / `ErrorCode` mapping without secret leaks |
| Tools, reminders & session read APIs | 3 | Global timezones (Tokyo), reminder persistence, session/telemetry DTOs |
| WebSocket session integration | 3 | End-to-end mocked text turn, barge-in abort/trim, TTS browser fallback |

### 2 — Integration Smoke Test (servers must be running)

```bash
# Terminal 1 — start Redis
docker compose up -d redis

# Terminal 2 — start backend
pnpm --dir apps/server dev

# Terminal 3 — start frontend
pnpm --dir apps/web dev
```

Then open **http://localhost:3000** in Chrome or Edge (required for `AudioWorklet`).

| Check | Expected |
|---|---|
| `GET http://localhost:8080/health` | `{"ok":true,"ts":...}` |
| `GET http://localhost:8080/metrics` | Prometheus text format, `turn_latency_ms_bucket` present |
| Browser console | No red errors; WebSocket connects |
| Mic button click | Recording indicator turns active |
| Speak a sentence | Live transcript appears on screen |
| Assistant responds | Audio plays; transcript shows assistant reply |
| Interrupt while speaking | Audio stops immediately (barge-in) |

### 3 — Voice Tool Testing (manual)

Say these exact phrases and verify the assistant's reply:

| Phrase | Expected tool called | Expected reply format |
|---|---|---|
| *"What time is it in London?"* | `get_current_time` | Current time in London |
| *"Set a reminder to drink water in 5 minutes"* | `set_reminder` | Confirmation message |
| *"What's the weather in Pokhara?"* | `get_weather` | Temperature + conditions |

### 4 — Evaluation Scripts

```bash
# Latency percentiles from server.log
pnpm --dir apps/server eval:latency

# WER benchmark (requires DEEPGRAM_API_KEY + WAV files in eval/recordings/)
pnpm --dir apps/server eval:wer
```

### 5 — Observability

```bash
# Tail live Prometheus metrics
curl http://localhost:8080/metrics | grep turn_latency
```

---

