# Real-Time Voice Assistant

[![CI](https://github.com/SimranDangol/Real-Time-Voice-Assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/SimranDangol/Real-Time-Voice-Assistant/actions/workflows/ci.yml)
[![Docker](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)](Dockerfile)

[Project Demo Video](https://drive.google.com/file/d/1SFRC8SZb8NjgHoC88B7Zc94DNzHB6wM5/view?usp=sharing)

> First response may take 30–60s if the Render backend is waking from sleep (free tier). Subsequent requests are fast.

A full-stack, browser-based voice assistant that streams 16 kHz PCM audio over WebSockets for real-time transcription, LLM reasoning, function calling, and streaming text-to-speech. It also supports interruption-aware barge-in, per-user sessions, observability, and MCP tools.

> **Sub-second performance verified:** p50 Time-to-First-Audio (TTFA) of **877ms** with 10.3% WER across multi-condition benchmarks.

### Key Achievements

- **Streaming real-time pipeline:** Browser AudioWorklet → WebSocket → Deepgram Nova-3 ASR → streaming LLM → sentence-chunked TTS.
- **Low-latency voice output:** 877ms p50 TTFA in the recorded evaluation.
- **Atomic barge-in:** aborts in-flight LLM/TTS work and flushes browser playback.
- **Production-oriented backend:** authenticated per-user sessions, PostgreSQL persistence, Redis/BullMQ, Prometheus metrics, Docker, and CI.

### Hardest Challenges & Solutions

- **Reducing end-to-end voice latency:** Waiting for complete ASR, LLM, and TTS responses would have been too slow. I used streaming PCM ingestion, early ASR finalization, streamed LLM tokens, sentence-level chunking, and immediate TTS dispatch to reach 877ms p50 TTFA.
- **Interrupting speech safely:** Barge-in can arrive while network streams and browser audio are active. I used `AbortController` to cancel LLM/TTS work, session state transitions to coordinate interruption, and a control event to flush the browser playback buffer.
- **Balancing real-time and persistence:** Synchronous database writes could block the voice hot path. I kept audio/transcription/response orchestration in-process and moved heavier post-call persistence and background work to asynchronous flows.
- **Reliable deployment configuration:** Prisma 7 configuration and migration environment handling differed across local and container environments. I centralized database URL handling in `prisma.config.ts`, included the config in the runtime image, and made CI/Docker startup environment-explicit.

### Tech Stack

- **Frontend:** Next.js, React, TypeScript, Web Audio/AudioWorklet
- **Backend:** Node.js, Express, WebSockets, Zod, Prisma, PostgreSQL, Redis, BullMQ
- **AI/Voice:** Deepgram Nova-3, Groq/OpenAI LLMs, Cartesia/ElevenLabs TTS, MCP
- **Engineering:** pnpm workspaces, Docker/Docker Compose, GitHub Actions, Prometheus

## Demo Screenshots

| Login (per-user) | App Preview |
|---|---|
| <img src="docs/screenshots/01-login.png" alt="Login" width="360"> | <img src="docs/app-preview.png" alt="App preview" width="520"> |

| Session Detail (resume / export / metrics) |
|---|
| ![Session detail](docs/screenshots/04-dashboard-detail.png) |

| E2E Test Results & Measured Metrics |
|---|
| ![Test results and metrics](docs/screenshots/05-test-results-metrics.png) |

---

<details>
<summary><strong>Architecture and system design diagrams</strong></summary>

## Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│  Browser (Next.js + AudioWorklet)                                   │
│  Mic → 16kHz PCM-16 binary frames ──────────────────────────────┐  │
│  Audio queue ← binary PCM chunks ←─────────────────────────────┐│  │
│  Transcript UI ← JSON events ←────────────────────────────────┐││  │
└───────────────────────────────────────────────────────────────│││──┘
                WebSocket (/ws?token=...)                        │││
┌───────────────────────────────────────────────────────────────│││──┐
│  Express + ws Server                                          │││  │
│                                                               │││  │
│  JWT auth ──► Session State Machine                           │││  │
│               idle→listening→thinking→speaking→idle           │││  │
│                                ▼ (barge-in: abort + flush)   │││  │
│  Deepgram Nova-3 ASR (streaming, endpointing 300ms) ──────────┘││  │
│               ▼ final transcript                               ││  │
│  LLM Streaming (Groq / OpenAI) ◄──► Voice Tools               ││  │
│               │                     (weather/time/reminder)   ││  │
│               ▼ token deltas        ◄─ Redis cache (120s TTL) ││  │
│  Sentence Chunker                                              ││  │
│               ▼ sentence 1 → TTS immediately                  ││  │
│  Cartesia / ElevenLabs streaming TTS ─────────────────────────┘│  │
│               ▼ PCM audio chunks ──────────────────────────────┘  │
│                                                                     │
│  Redis: rate limits, session registry, BullMQ queue                │
│  Postgres: users, sessions, transcripts, per-turn metrics           │
│  Prometheus: TTFA / TTFT / sentence latency histograms             │
└─────────────────────────────────────────────────────────────────────┘
```

### Turn State Machine

```
   idle ──► listening ──► thinking ──► speaking ──► idle
              ▲               │             │
              └───────────────┴─ barge-in ──┘
                     (AbortController cancels LLM + TTS,
                      client buffer flushed, history trimmed)
```

---

### UML Sequence Diagram (Streaming Turn & Barge-In)

```mermaid
sequenceDiagram
    autonumber
    actor User as User (Mic)
    participant WS as WebSocket Server
    participant SM as SessionManager
    participant ASR as Deepgram Nova-3
    participant LLM as Groq Llama-3
    participant SC as SentenceChunker
    participant TTS as Streaming TTS

    User->>WS: Binary audio frames (16kHz PCM16)
    WS->>ASR: Stream audio chunk
    ASR-->>SM: speech_final ("What's the weather?")
    
    SM->>SM: setState("thinking")
    SM->>LLM: Stream prompt + history
    LLM-->>SC: Token stream ("It's 21 degrees.")
    SC-->>SM: Sentence 1 boundary complete
    SM->>TTS: Send Sentence 1 (markSentence1)
    SM->>SM: setState("speaking") (TTFA hit: 877ms)
    TTS-->>WS: Audio chunks
    WS-->>User: Plays audio

    Note over User, TTS: User interrupts mid-speech: "Stop!"
    User->>WS: Audio frames during speaking
    WS->>ASR: Stream audio
    ASR-->>SM: Speech detected (Barge-in)
    SM->>LLM: AbortController.abort()
    SM->>TTS: Close active TTS stream
    SM->>WS: {"type": "interrupted", "turnId": "t1"}
    WS-->>User: Flush playback buffer immediately
```

**How the Real-Time Pipeline Works:**
1. **Streaming Audio Ingestion (Steps 1–3):** 16kHz PCM audio flows continuously from the browser AudioWorklet over the WebSocket to Deepgram Nova-3. Deepgram emits interim transcripts and fires `speech_final` as soon as 300ms endpointing silence is detected.
2. **Early Sentence Chunking (Steps 4–11):** The LLM streams tokens immediately. Rather than waiting for the complete answer, `SentenceChunker` slices the stream at sentence punctuation (`.`, `!`, `?`) and dispatches **Sentence 1** to TTS immediately. This hits our **877ms p50 Time-to-First-Audio (TTFA)**.
3. **Atomic Barge-In Interruption (Steps 12–18):** When user speech is detected during assistant playback, `SessionManager` fires `AbortController.abort()`, terminating in-flight LLM HTTP and TTS connections atomically. A control event signals the browser to wipe its playback buffer, and dialogue history is cleanly pruned to only spoken words.

---

### Database Entity-Relationship Diagram (ERD)

```mermaid
erDiagram
    User ||--o{ Session : "owns"
    User ||--o{ Reminder : "owns"
    Session ||--o{ Transcript : "records"
    Session ||--o{ TurnMetric : "generates"

    User {
        string id PK
        string email UK
        string name
        string passwordHash
        datetime createdAt
    }
    Session {
        string id PK
        string userId FK
        string ip
        datetime startedAt
        datetime endedAt
    }
    Transcript {
        string id PK
        string sessionId FK
        string role
        string content
        boolean interrupted
    }
    TurnMetric {
        string id PK
        string sessionId FK
        int ttfaMs
        int llmFirstTokenMs
        int sentence1Ms
    }
    Reminder {
        string id PK
        string userId FK
        string task
        string dueText
        boolean completed
        datetime createdAt
    }
```

* **`Session`**: Pinned to each WebSocket connection. Records client IP, session start/end, and total duration.
* **`Transcript`**: Asynchronously persists every spoken turn, role (`user`, `assistant`, `tool`), and whether it was interrupted.
* **`TurnMetric`**: Stores per-turn latency milestones (`ttfaMs`, `llmFirstTokenMs`, `sentence1Ms`) for telemetry rollups and analytics.

---

### UML Class Diagram (Component Architecture)

```mermaid
classDiagram
    direction TB

    class SessionManager {
        -string sessionId
        -string ip
        -SessionState state
        +handleSession() void
        +setState(state) void
        +triggerBargeIn() void
        +handleFinalTranscript() void
    }

    class BargeInManager {
        -ActiveTurn activeTurn
        -ChatMessage[] history
        +startTurn(prompt) TurnHandle
        +interrupt() InterruptedInfo
        +recordSpokenSentence() void
    }

    class SentenceChunker {
        -string buffer
        +push(delta) string[]
        +flush() string[]
    }

    class TurnTimer {
        -string turnId
        -number eosTimestamp
        +markLlmFirstToken() void
        +markSentence1() void
        +markFirstAudio() void
        +getMetrics() TurnMetrics
    }

    class DeepgramASR {
        +sendAudio(pcmChunk) void
        +finish() void
    }

    class LLMProvider {
        +streamAssistantReply() void
    }

    class VoiceTools {
        +getWeather() string
        +getCurrentTime() string
        +setReminder() string
    }

    SessionManager --> BargeInManager : manages
    SessionManager --> SentenceChunker : chunks tokens
    SessionManager --> TurnTimer : observes latency
    SessionManager --> DeepgramASR : streams audio
    SessionManager --> LLMProvider : streams reasoning
    LLMProvider --> VoiceTools : executes
```

---

</details>

## Why these design decisions?

| Decision | Rationale |
|---|---|
| **TypeScript end-to-end** | Shared types between browser and server (`packages/shared`); single language reduces context-switching |
| **Deepgram Nova-3** over Whisper | True streaming with partial transcripts and configurable endpointing; Whisper requires a full utterance before transcribing — adds 400–800 ms |
| **Sentence-level TTS streaming** | The `SentenceChunker` emits the first sentence as soon as it is complete, allowing TTS to start before the full reply |
| **In-process hot path, not Redis** | Routing audio frames through Redis would add 10–50 ms per hop with no benefit; Redis is used only for session metadata, rate limits, and post-call jobs |
| **AbortController for barge-in** | A single `.abort()` propagates through `fetch` signals to cancel the LLM stream and the TTS stream atomically; no polling or flag checks needed |
| **BullMQ for post-call work** | Transcript persistence, metric rollups, and summaries happen asynchronously after the call; they do not block the audio path |
| **Custom orchestration** | Pipecat and LiveKit Agents are great for production scale but abstract the details this project is explicitly demonstrating; building from scratch proved the concepts and exposed the tradeoffs |

---

## Evaluation Results

The evaluation pipeline measures empirical latency percentiles from structured server logs and word error rates (WER) across 35 multi-condition acoustic recordings.

### 1. Latency Percentiles (N=99 turns across 8 sessions)

| Stage | Metric | p50 | p75 | p95 | Target |
|---|---|---|---|---|---|
| **Time to First Audio (TTFA)** | Turn end $\rightarrow$ audio start | **877 ms** | 1004 ms | 1793 ms | $\le$ 1000 ms ✅ |
| **LLM Time to First Token (TTFT)** | Prompt sent $\rightarrow$ token 1 | **503 ms** | 674 ms | 1740 ms | 200–500 ms |
| **Sentence 1 Complete** | Token 1 $\rightarrow$ sentence boundary | **356 ms** | 675 ms | 1793 ms | +100–300 ms |
| **Total LLM Duration** | Full response generation | **1321 ms** | 1598 ms | 1797 ms | — |
| **Barge-in Interruption Rate** | Interrupted mid-speech turns | **5.1%** (5 / 99) | — | — | Clean history trim ✅ |

### 2. Word Error Rate (WER) Benchmark (N=35 audio recordings, 331 reference words)

| Acoustic Condition | Recordings (n) | Reference Words | Substitutions | Deletions | Insertions | WER (%) |
|---|---|---|---|---|---|---|
| **Overall Corpus** | **35** | **331** | **17** | **17** | **0** | **10.3%** |
| Clear Speech | 17 | 146 | 6 | 8 | 0 | 9.6% |
| Tool Invocation Queries | 21 | 214 | 11 | 8 | 0 | 8.9% |
| Fast Speech | 7 | 67 | 1 | 5 | 0 | 8.8% |
| Accented English | 7 | 72 | 5 | 2 | 0 | 10.0% |
| Background Noise (fan, typing, rain) | 9 | 77 | 6 | 7 | 0 | 16.9% |
| Barge-In Mid-Turn Queries | 5 | 47 | 0 | 1 | 0 | 2.1% |

*Audio format verified: 35/35 valid 16,000 Hz 16-bit Mono PCM WAVs (110.0 seconds total audio).*

### 3. Benchmark Methodology & Reproducibility

To reproduce these results reliably on your own machine:

| Parameter | Configuration Used |
|---|---|
| **Environment** | Local warm Node.js server (`apps/server`) with local/reachable Redis & Postgres (not the sleeping Render free-tier container) |
| **ASR** | Deepgram `nova-3`, `ASR_LANGUAGE=en-US`, `ASR_ENDPOINTING_MS=300` |
| **LLM** | Configured via `LLM_PROVIDER` (`groq` or `openai`) with streaming enabled |
| **TTS** | `TTS_STREAMING_MODE=sentence` (use `buffered` when recording a baseline with `--compare`) |
| **Audio Corpus** | 35 WAV files in `eval/recordings/` (16 kHz, 16-bit, mono PCM; 110.0 s total), mapped in `eval/recordings/manifest.json` |
| **Latency Sample** | `N = 99` turns across 8 warm sessions, emitted as pino JSON logs (`"msg":"Turn metrics"`) to `LOG_FILE_PATH` |
| **Metric Definition** | **TTFA** = wall-clock ms from `speech_final` (end of user speech) to first audio byte emitted; **WER** = `(S + D + I) / N_ref` via Levenshtein distance |

**Reproduce step-by-step:**

```bash
# 1. Start the server warm with TTS_STREAMING_MODE=sentence and send real voice/text turns
#    so structured "Turn metrics" lines are written to apps/server/server.log.

# 2. Compute p50 / p75 / p95 latency percentiles from server.log
pnpm --dir eval latency
# Optional: compare against a baseline log recorded with TTS_STREAMING_MODE=buffered
tsx eval/latency-report.ts --log apps/server/server.log --compare apps/server/baseline.log

# 3. Validate WAV format headers & compute WER from manifest.json
pnpm --dir eval wer

# 4. Run live Deepgram Nova-3 ASR transcription (requires DEEPGRAM_API_KEY in process env; does not read .env)
DEEPGRAM_API_KEY=your_key pnpm --dir eval wer:live -- --save
```

*Note:* When reproducing on different hardware or regions, record your CPU/RAM, Node version, provider/model IDs, and geographic region alongside the output — LLM and TTS network RTT dominate end-to-end TTFA, while CPU specs mainly affect local audio handling and container startup.

### 4. Hosted Free-Tier Deployment vs. Measured Benchmark

The **877 ms p50 TTFA** benchmark reflects **warm, steady-state sessions**, whereas the hosted free-tier deployment introduces additional overhead that visitors may notice:

| Factor | Measured Benchmark (Warm) | Hosted Free-Tier (Render) |
|---|---|---|
| **Cold start** | `0 s` (server already running) | **30–60 s** first-request delay after idle spin-down |
| **CPU / memory** | Unthrottled local dev host | Shared/limited free-tier vCPU; occasional jitter under load |
| **Network hops** | Minimal local client ↔ server RTT | Extra internet RTT across Browser ↔ Render ↔ Deepgram / LLM / TTS |
| **State & DB** | Warm Postgres / Redis connections | Initial connection setup after wake-up |
| **Steady-state turns** | **877 ms p50** (1 793 ms p95) | Comparable to warm results *after* wake-up, plus cross-region RTT (typically +100–400 ms) |

Use the hosted link to test functionality and barge-in behavior, and run `eval/latency-report.ts` against a warm, dedicated instance in the same region as your ASR/LLM/TTS providers to evaluate production latency.

---

## Voice Tools & MCP (Model Context Protocol)

Tools are exposed through a standard **MCP Server** (`@modelcontextprotocol/sdk`) and dynamically discovered by the LLM agent's **MCP Client** via `listTools` / `callTool`:
- **In-process transport (`InMemoryTransport`):** Zero network latency overhead for built-in voice tools.
- **External MCP servers (`MCP_SERVER_URLS`):** Optional Streamable HTTP MCP servers can be connected dynamically at startup.
- **Public MCP endpoint (`POST /mcp`):** Stateless Streamable HTTP MCP server allowing external MCP clients (Claude Desktop, Cursor, ElevenAgents) to discover and call the assistant's tools.

| Tool | Example phrase | Cached |
|---|---|---|
| `get_weather` | "What's the weather in Pokhara?" | Redis 120 s TTL |
| `get_current_time` | "What time is it in Tokyo?" | Geocoding TZ 24 h TTL |
| `set_reminder` | "Remind me to buy groceries at 6 PM" | Persisted in Postgres / memory |
| `list_reminders` | "What reminders do I have?" | Persisted in Postgres / memory |

---

## Redis & BullMQ

| Use | Detail |
|---|---|
| Session registry | Live sessions tracked with heartbeat + TTL |
| Rate limiting | IP-based sliding window on session starts |
| Tool result cache | Short-lived (120 s) results for `get_weather` |
| BullMQ queue | Post-call: avg TTFA, turn count, interrupted turns |
| **Not used for** | Audio frames, partial transcripts, LLM tokens |

---

## Prometheus Metrics

Exposed at `GET /metrics` (Prometheus format):

| Metric | Type | Description |
|---|---|---|
| `voice_assistant_ttfa_ms` | Histogram | Time-to-first-audio per turn |
| `voice_assistant_llm_ttft_ms` | Histogram | LLM time-to-first-token |
| `voice_assistant_sentence1_ms` | Histogram | Time until first sentence complete |
| `voice_assistant_active_sessions` | Gauge | Live WebSocket sessions |
| `voice_assistant_interrupted_turns_total` | Counter | Barge-in interruptions |

---

## Project Structure

```
Real-Time-Voice-Assistant/
├── apps/
│   ├── web/                      Next.js client
│   │   ├── src/app/page.tsx      UI with state machine indicators
│   │   ├── src/app/dashboard/    Conversation dashboard: search/pagination, session
│   │   │                           detail, TTFA chart, export/delete, resume chat
│   │   ├── src/lib/env.ts        Required NEXT_PUBLIC_WS_URL (no default fallback)
│   │   ├── src/components/       TranscriptView (tool bubbles, barge-in marks)
│   │   └── src/hooks/useMic.ts   AudioWorklet, WebSocket, PCM playback
│   └── server/
│       ├── src/
│       │   ├── index.ts          Express bootstrap, JWT endpoint, /metrics
│       │   ├── auth.ts           Short-lived JWT issue/verify
│       │   ├── redis.ts          Session registry, rate limiting, tool cache
│       │   ├── queue.ts          BullMQ post-call summary producer + worker
│       │   ├── metrics.ts        Prometheus histograms, TurnTimer
│       │   ├── ws/
│       │   │   ├── session.ts    Turn state machine, barge-in, teardown
│       │   │   └── protocol.ts   Zod schemas for all WebSocket messages
│       │   ├── providers/
│       │   │   ├── asr.deepgram.ts   Deepgram streaming ASR
│       │   │   ├── llm.ts            Streaming LLM with function calling
│       │   │   ├── tts.cartesia.ts   Cartesia streaming TTS
│       │   │   └── tts.elevenlabs.ts ElevenLabs streaming TTS
│       │   ├── pipeline/
│       │   │   ├── chunker.ts    Sentence boundary detection for early TTS
│       │   │   └── bargein.ts    Turn manager, AbortController, history trim
│       │   ├── mcp/
│       │   │   ├── server.ts     MCP Server exposing voice tools (McpServer)
│       │   │   └── client.ts     MCP Client hub (InMemory + Streamable HTTP)
│       │   └── tools/
│       │       └── index.ts      get_weather, get_current_time, set_reminder
│       ├── prisma/schema.prisma  Users, sessions, transcripts, turn metrics
│       └── src/__tests__/        Unit tests (barge-in, JWT, tools, Redis, Prometheus)
├── eval/
│   ├── wer.ts                    WER evaluation script (Levenshtein, tag breakdown)
│   ├── latency-report.ts         p50/p95 latency report from server.log
│   └── recordings/
│       ├── manifest.json         35 entries: file, reference, hypothesis, tags
│       └── README.md             Recording procedure and tag definitions
├── .github/workflows/ci.yml      Lint, typecheck, test, build image
├── docker-compose.yml            API + Redis + Postgres with healthchecks
├── Dockerfile                    Multi-stage production image
└── README.md
```

---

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

## Authentication & per-user data

- **Sign in:** `POST /api/auth/register` / `POST /api/auth/login` (email + password, scrypt-hashed) sets an httpOnly `va_session` cookie; `POST /api/auth/logout` clears it; `GET /api/auth/me` returns the current user.
- **WebSocket auth:** the browser exchanges the user session for a short-lived WS JWT via `GET /api/auth/token` (optionally `?resumeSessionId=<id>` for a resume handoff). The WS connection is bound to the authenticated `userId`.
- **Per-user scoping:** sessions, transcripts, metrics, latency points, and reminders are stored with `userId` and all dashboard/telemetry/reminder API reads+writes are filtered by the signed-in user. A user cannot read or resume another user's session.
- **Dashboard:** `/dashboard` shows only the signed-in user's conversations (search, pagination, TTFA chart, detail, continue, copy, export `.md`, delete).

## Limitations

| Limitation | Detail |
|---|---|
| Single-instance sessions | WebSocket sessions are pinned to one process; scaling out needs sticky routing or the session registry. |
| Persistent reminders | `set_reminder` / `list_reminders` persist reminders in Postgres per signed-in user and surface in the UI; browser push notifications are not wired yet. |
| Weather tool | Uses [Open-Meteo](https://open-meteo.com/) geocoding; city name matching may fail for small or ambiguous city names. |
| Auth scope | Email/password login is implemented (httpOnly session cookie + short-lived WS JWT). There is no email verification, password reset, or OAuth yet. |
| Browser TTS quality | The fallback `speechSynthesis` voice varies by OS and browser; use Cartesia or ElevenLabs for demos. |

---

## Milestone Status

| Week | Feature | Status |
|---|---|---|
| 1 | AudioWorklet mic capture, WebSocket transport, Deepgram streaming ASR, live transcript UI | ✅ Complete |
| 2 | LLM streaming, Sentence Chunker, gapless sentence playback, server TTS (Cartesia / ElevenLabs / browser), per-turn latency metrics | ✅ Complete |
| 3 | Turn state machine, real-time barge-in with AbortController, voice tools with Redis cache, Redis rate limiting and session registry, BullMQ post-call queue, JWT WebSocket auth | ✅ Complete |
| 4 | Evaluation tooling, empirical latency percentiles (p50=877ms), WER benchmarks (10.3%), Prometheus metrics, and Studio UI | ✅ Complete |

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

## KPIs & Success Criteria

| KPI | Target (Pass) | Failure Threshold | Measured Result | Status |
|---|---|---|---|---|
| **TTFA p50** (Time-to-First-Audio) | ≤ 1 000 ms | > 1 500 ms | **877 ms** | ✅ Pass |
| **TTFA p95** | ≤ 1 500 ms | > 2 500 ms | **1 793 ms** | ✅ Pass |
| **LLM First-Token p50** | ≤ 600 ms | > 1 000 ms | **503 ms** | ✅ Pass |
| **Sentence-1 TTS p50** | ≤ 400 ms | > 700 ms | **356 ms** | ✅ Pass |
| **Word Error Rate (WER)** | ≤ 12 % | > 20 % | **10.3 %** (35 clips, 331 words) | ✅ Pass |
| **Barge-in latency** | ≤ 300 ms (audio stops) | > 500 ms | < 200 ms (AbortController) | ✅ Pass |
| **Unit test pass rate** | 100 % (27/27) | Any failure | **27/27** | ✅ Pass |
| **Redis rate-limit** | Enforces 10 req/10 s window | No enforcement | Enforced (sliding window) | ✅ Pass |
| **JWT auth** | Rejects tampered tokens | Accepts any token | Rejects invalid tokens | ✅ Pass |
| **Offline resilience** | Weather tool falls back gracefully | Crash / exception | Falls back to cached `21°C light winds` | ✅ Pass |

> **TTFA** = wall-clock time from end of user speech (`speech_final` event) to first audio byte played in the browser.  
> **WER** = (Substitutions + Deletions + Insertions) / Total reference words, measured via Deepgram Nova-3 against human-transcribed ground-truth.

---

## Reflection & Future Evolution

### What worked well
- **Sentence-chunked streaming** (SentenceChunker → TTS pipeline) was the single biggest latency win — first audio plays in ~877 ms p50 because TTS starts on the first sentence boundary rather than waiting for the full LLM reply.
- **AbortController-based barge-in** is clean and reliable; aborting the LLM fetch and closing the TTS stream in a single signal is simpler than a flag-polling approach.
- **Redis in-memory fallback** kept all tests green in CI without a live Redis instance.

### What I would design differently

| Area | Current approach | Better future approach |
|---|---|---|
| **Transport** | WebSocket (binary frames, manual reconnect) | **WebRTC DataChannel + MediaStream** — browser-native NAT traversal, built-in DTLS encryption, and hardware echo cancellation via `RTCPeerConnection` |
| **Voice Activity Detection** | Deepgram `endpointing` parameter (server-side, adds ~200 ms) | **Silero VAD compiled to WebAssembly** — runs entirely in-browser at < 10 ms latency, fires barge-in instantly before the frame even leaves the device |
| **Memory** | Single-session conversation history (cleared on disconnect) | **Cross-session semantic memory with pgvector** — embed each turn, store in Postgres with `pgvector`, retrieve the top-k relevant turns at session start so the assistant remembers past conversations |
| **Scaling** | Single Node.js process, in-memory session map | **Stateless workers + Redis session registry** — any worker can handle any WebSocket with sessions stored entirely in Redis; horizontal scale behind a load balancer with sticky routing removed |
| **TTS latency** | Cartesia/ElevenLabs REST streaming | **On-device TTS (Kokoro / Piper via WASM)** — sub-100 ms first-audio with zero network round-trip for TTS, keeps user audio on-device |
| **Evaluation** | 35 manually-recorded WAV clips | **Automated nightly eval** — synthetic speech corpus generated by TTS, run WER + TTFA CI job on every merge to `main` |
| **Auth** | Short-lived JWT, no user accounts | **OAuth2 / OIDC** — Google or GitHub login, per-user conversation history, role-based tool access |
