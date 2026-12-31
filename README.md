# Real-Time Voice Assistant

[![CI](https://github.com/SimranDangol/Real-Time-Voice-Assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/SimranDangol/Real-Time-Voice-Assistant/actions/workflows/ci.yml)
[![Docker](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)](Dockerfile)

[Project Demo Video](https://drive.google.com/file/d/1SFRC8SZb8NjgHoC88B7Zc94DNzHB6wM5/view?usp=sharing)

> First response may take 30–60s if the Render backend is waking from sleep (free tier). Subsequent requests are fast.

A full-stack, browser-based voice assistant that streams 16 kHz PCM audio over WebSockets for real-time transcription, LLM reasoning, function calling, and streaming text-to-speech. It also supports interruption-aware barge-in, per-user sessions, observability, and MCP tools.

> **877 ms p50 TTFA in warm local sessions** (10.3% WER across 35 multi-condition recordings; see cold-start note above for Render free-tier hosting).

### Key Achievements

- **Streaming real-time pipeline:** Browser AudioWorklet → WebSocket → Deepgram Nova-3 ASR → streaming LLM → sentence-chunked TTS.
- **Low-latency voice output:** 877 ms p50 TTFA in warm local sessions (1 793 ms p95).
- **Atomic barge-in:** aborts in-flight LLM/TTS work and flushes browser playback.
- **Production-oriented backend:** authenticated per-user sessions, PostgreSQL persistence, Redis/BullMQ, Prometheus metrics, Docker, and CI.

### Hardest Challenges & Solutions

- **Reducing end-to-end voice latency:** Waiting for complete ASR, LLM, and TTS responses would have been too slow. I used streaming PCM ingestion, early ASR finalization, streamed LLM tokens, sentence-level chunking, and immediate TTS dispatch to reach 877 ms p50 TTFA in warm local sessions.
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

## Documentation

- **[Architecture & System Design Diagrams](docs/architecture.md)** — Pipeline ASCII diagram, turn state machine, sequence diagram, ERD, and class diagram.
- **[Local Setup, Environment Variables & Testing](docs/setup.md)** — Quick start, Docker Compose, full env var reference, evaluation scripts, and end-to-end testing guide.

---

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

### 1. Latency Percentiles (N=99 turns across 8 warm local sessions)

| Stage | Metric | p50 | p75 | p95 | Target |
|---|---|---|---|---|---|
| **Time to First Audio (TTFA)** | Turn end $\rightarrow$ audio start | **877 ms** | 1004 ms | 1793 ms | $\le$ 1000 ms — p50 ✅, p95 ❌ |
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

## Setup & Testing

See **[docs/setup.md](docs/setup.md)** for installation, required environment variables, Docker Compose startup, evaluation scripts, and unit/integration testing instructions.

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

## KPIs & Success Criteria

| KPI | Target (Pass) | Failure Threshold | Measured Result | Status |
|---|---|---|---|---|
| **TTFA p50** (Time-to-First-Audio) | ≤ 1 000 ms | > 1 500 ms | **877 ms** | ✅ Pass |
| **TTFA p95** | ≤ 1 500 ms | > 2 500 ms | **1 793 ms** | ⚠️ Not met |
| **LLM First-Token p50** | ≤ 600 ms | > 1 000 ms | **503 ms** | ✅ Pass |
| **Sentence-1 TTS p50** | ≤ 400 ms | > 700 ms | **356 ms** | ✅ Pass |
| **Word Error Rate (WER)** | ≤ 12 % | > 20 % | **10.3 %** (35 clips, 331 words) | ✅ Pass |
| **Barge-in latency** | ≤ 300 ms (audio stops) | > 500 ms | < 200 ms (AbortController) | ✅ Pass |
| **Unit test pass rate** | 100 % (27/27) | Any failure | **27/27** | ✅ Pass |
| **Redis rate-limit** | Enforces 10 req/10 s window | No enforcement | Enforced (sliding window) | ✅ Pass |
| **JWT auth** | Rejects tampered tokens | Accepts any token | Rejects invalid tokens | ✅ Pass |
| **Offline resilience** | Weather tool falls back gracefully | Crash / exception | Logs warning & returns graceful error when Open-Meteo is unreachable | ✅ Pass |

> **TTFA** = wall-clock time from end of user speech (`speech_final` event) to first audio byte played in the browser.  
> **WER** = (Substitutions + Deletions + Insertions) / Total reference words, measured via Deepgram Nova-3 against human-transcribed ground-truth.

---

## Reflection & Future Evolution

### What worked well
- **Sentence-chunked streaming** (SentenceChunker → TTS pipeline) was the single biggest latency win — first audio plays in 877 ms p50 TTFA in warm local sessions because TTS starts on the first sentence boundary rather than waiting for the full LLM reply.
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
| **Auth** | Email/password accounts (`scrypt`, httpOnly `va_session` cookie, short-lived WS JWT) | **OAuth2 / OIDC** — Google or GitHub login, email verification, password reset, and role-based tool access |
