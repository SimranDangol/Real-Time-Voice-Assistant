import express, { type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import helmet from "helmet";
import http from "node:http";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { handleSession } from "./ws/session.js";
import { logger } from "./logger.js";
import { getConfig } from "./config.js";
import {
  clearUserSessionCookie,
  issueUserSession,
  issueWsToken,
  readUserSession,
  setUserSessionCookie,
  validateAuthConfig,
  verifyWsToken,
} from "./auth.js";
import { hashPassword, verifyPassword } from "./password.js";
import { initQueue, closeQueue } from "./queue.js";
import { closeRedis, connectRedis } from "./redis.js";
import { prometheusRegistry } from "./metrics.js";
import {
  closeDatabase,
  completeReminder,
  connectDatabase,
  createUser,
  deleteSession,
  findUserByEmail,
  findUserById,
  getSessionDetail,
  getTelemetrySummary,
  listLatencyPoints,
  listReminders,
  listSessions,
  startRetentionCleanup,
} from "./db.js";
import { captureError, flushErrorReporting, initErrorReporting } from "./sentry.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createVoiceMcpServer } from "./mcp/server.js";
import { closeMcpClients, initMcpTools } from "./mcp/client.js";
import { AppError, toAppError } from "./errors.js";

// Configuration is validated once, fail-fast, at first access. There are no
// default values for origins, ports, or any other setting in code.
const config = getConfig();

const REMINDERS_PAGE_LIMIT = 20;

const SessionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  q: z.string().trim().max(100).optional(),
});

const LatencyPointsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(60),
});

const app = express();

// ── Security Middleware ──────────────────────────────────────────────────────
app.disable("x-powered-by");
if (config.nodeEnv === "production") {
  app.set("trust proxy", 1);
}
app.use(helmet());
app.use(
  cors({
    origin: config.allowedOrigins,
    credentials: true,
  }),
);
app.use(express.json({ limit: "16kb" }));

// Minimal in-memory rate limiter (per IP) for sensitive endpoints.
type RateBucket = { count: number; resetAt: number };
const rateBuckets = new Map<string, RateBucket>();
function rateLimit(opts: { windowMs: number; max: number; keyPrefix: string }) {
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const key = `${opts.keyPrefix}:${ip}`;
    const existing = rateBuckets.get(key);
    const bucket = !existing || existing.resetAt <= now
      ? { count: 0, resetAt: now + opts.windowMs }
      : existing;
    bucket.count += 1;
    rateBuckets.set(key, bucket);
    if (bucket.count > opts.max) {
      res.status(429).json({
        ok: false,
        error: { code: "rate_limited", message: "Too many requests. Please try again later." },
      });
      return;
    }
    next();
  };
}
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) {
    if (bucket.resetAt <= now) rateBuckets.delete(key);
  }
}, 60_000).unref();

function getAuthedUserId(req: Request): string | null {
  const session = readUserSession(req);
  return session?.userId ?? null;
}

function requireAuth(req: Request, res: Response): string | null {
  const userId = getAuthedUserId(req);
  if (!userId) {
    res.status(401).json({ ok: false, error: { code: "unauthorized", message: "Sign in required." } });
    return null;
  }
  return userId;
}

const RegisterSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(8).max(200),
  name: z.string().trim().max(100).optional(),
});
const LoginSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(200),
});

// ── Auth routes ───────────────────────────────────────────────────────────────
app.post("/api/auth/register", rateLimit({ windowMs: 15 * 60_000, max: 20, keyPrefix: "register" }), async (req, res, next) => {
  try {
    const parsed = RegisterSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: { code: "bad_request", message: "Invalid email or password (min 8 chars)." } });
      return;
    }
    const { email, password, name } = parsed.data;
    const existing = await findUserByEmail(email);
    if (existing) {
      res.status(409).json({ ok: false, error: { code: "conflict", message: "An account with this email already exists." } });
      return;
    }
    const user = await createUser(email, hashPassword(password), name);
    const token = issueUserSession(user.id, user.email);
    setUserSessionCookie(res, token);
    res.status(201).json({ ok: true, user: { id: user.id, email: user.email, name: user.name } });
  } catch (err) {
    next(err);
  }
});

app.post("/api/auth/login", rateLimit({ windowMs: 15 * 60_000, max: 20, keyPrefix: "login" }), async (req, res, next) => {
  try {
    const parsed = LoginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: { code: "bad_request", message: "Invalid email or password." } });
      return;
    }
    const { email, password } = parsed.data;
    const user = await findUserByEmail(email);
    if (!user || !user.passwordHash || !verifyPassword(password, user.passwordHash)) {
      res.status(401).json({ ok: false, error: { code: "unauthorized", message: "Invalid email or password." } });
      return;
    }
    const token = issueUserSession(user.id, user.email);
    setUserSessionCookie(res, token);
    res.json({ ok: true, user: { id: user.id, email: user.email, name: user.name } });
  } catch (err) {
    next(err);
  }
});

app.post("/api/auth/logout", (_req, res) => {
  clearUserSessionCookie(res);
  res.json({ ok: true });
});

app.get("/api/auth/me", async (req, res, next) => {
  try {
    const userId = getAuthedUserId(req);
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: "unauthorized", message: "Not signed in." } });
      return;
    }
    const user = await findUserById(userId);
    if (!user) {
      clearUserSessionCookie(res);
      res.status(401).json({ ok: false, error: { code: "unauthorized", message: "Session invalid." } });
      return;
    }
    res.json({ ok: true, user });
  } catch (err) {
    next(err);
  }
});

// ── REST routes ───────────────────────────────────────────────────────────────
app.get("/", (_req, res) => {
  res.json({
    name: "Real-Time Voice Assistant API",
    status: "online",
    endpoints: {
      health: "/health",
      metrics: "/metrics",
      sessions: "/api/sessions",
      sessionDetail: "/api/sessions/:id",
      telemetry: "/api/telemetry/summary",
      latencyPoints: "/api/telemetry/latency-points",
      reminders: "/api/reminders",
      websocket: "/ws",
      mcp: "/mcp",
    },
  });
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, ts: Date.now() });
});

app.get("/metrics", async (_req, res, next) => {
  try {
    res.set("Content-Type", prometheusRegistry.contentType);
    res.end(await prometheusRegistry.metrics());
  } catch (err) {
    next(err);
  }
});

app.get("/api/auth/token", rateLimit({ windowMs: 5 * 60_000, max: 60, keyPrefix: "ws-token" }), async (req, res, next) => {
  try {
    const userId = requireAuth(req, res);
    if (!userId) return;
    const ip = req.socket.remoteAddress ?? "unknown";
    let sessionId: string = crypto.randomUUID();

    // Dashboard "Continue conversation": bind the new token/socket to the
    // persisted session being resumed so history seeds from that record.
    const resumeRaw = req.query.resumeSessionId;
    if (resumeRaw !== undefined) {
      const parsed = typeof resumeRaw === "string" ? z.string().uuid().safeParse(resumeRaw) : null;
      if (!parsed || !parsed.success) {
        res.status(400).json({
          ok: false,
          error: { code: "bad_request", message: "resumeSessionId must be a UUID" },
        });
        return;
      }
      const existing = await getSessionDetail(parsed.data, userId);
      if (!existing) {
        res.status(404).json({
          ok: false,
          error: { code: "not_found", message: "Session to resume was not found" },
        });
        return;
      }
      sessionId = parsed.data;
    }

    const tokenData = issueWsToken(sessionId, userId, ip);
    res.json({ ok: true, ...tokenData, sessionId });
  } catch (err) {
    next(err);
  }
});

app.get("/api/sessions", async (req, res, next) => {
  try {
    const userId = requireAuth(req, res);
    if (!userId) return;
    const parsed = SessionsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: { code: "bad_request", message: "Invalid sessions query parameters" },
      });
      return;
    }
    const { limit, offset, q } = parsed.data;
    const sessions = await listSessions({ limit, offset, query: q, userId });
    res.json({ ok: true, sessions });
  } catch (err) {
    next(err);
  }
});

app.get("/api/sessions/:id", async (req, res, next) => {
  try {
    const userId = requireAuth(req, res);
    if (!userId) return;
    const session = await getSessionDetail(req.params.id, userId);
    if (!session) {
      res.status(404).json({
        ok: false,
        error: { code: "not_found", message: "Session not found" },
      });
      return;
    }
    res.json({ ok: true, session });
  } catch (err) {
    next(err);
  }
});

app.delete("/api/sessions/:id", async (req, res, next) => {
  try {
    const userId = requireAuth(req, res);
    if (!userId) return;
    const deleted = await deleteSession(req.params.id, userId);
    if (!deleted) {
      res.status(404).json({
        ok: false,
        error: { code: "not_found", message: "Session not found" },
      });
      return;
    }
    res.json({ ok: true, deleted: true });
  } catch (err) {
    next(err);
  }
});

app.get("/api/telemetry/summary", async (req, res, next) => {
  try {
    const userId = requireAuth(req, res);
    if (!userId) return;
    const summary = await getTelemetrySummary(userId);
    res.json({ ok: true, summary });
  } catch (err) {
    next(err);
  }
});

app.get("/api/telemetry/latency-points", async (req, res, next) => {
  try {
    const userId = requireAuth(req, res);
    if (!userId) return;
    const parsed = LatencyPointsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: { code: "bad_request", message: "Invalid latency-points query parameters" },
      });
      return;
    }
    const points = await listLatencyPoints(parsed.data.limit, userId);
    res.json({ ok: true, points });
  } catch (err) {
    next(err);
  }
});

app.get("/api/reminders", async (req, res, next) => {
  try {
    const userId = requireAuth(req, res);
    if (!userId) return;
    const includeCompleted = req.query.all === "true";
    const reminders = await listReminders(includeCompleted, REMINDERS_PAGE_LIMIT, userId);
    res.json({ ok: true, reminders });
  } catch (err) {
    next(err);
  }
});

app.patch("/api/reminders/:id/complete", async (req, res, next) => {
  try {
    const userId = requireAuth(req, res);
    if (!userId) return;
    const updated = await completeReminder(req.params.id, userId);
    if (!updated) {
      res.status(404).json({
        ok: false,
        error: { code: "not_found", message: "Reminder not found" },
      });
      return;
    }
    res.json({ ok: true, reminder: updated });
  } catch (err) {
    next(err);
  }
});

/**
 * Stateless Streamable HTTP MCP Server endpoint.
 */
app.post("/mcp", async (req, res) => {
  const mcpServer = createVoiceMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  res.on("close", () => {
    void transport.close();
    void mcpServer.close();
  });

  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    logger.error({ err }, "MCP HTTP request error");
    captureError(err, { component: "mcp" });
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

app.all("/mcp", (_req, res) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed in stateless MCP mode" },
    id: null,
  });
});

// ── Global Express Error Handler ──────────────────────────────────────────────
// ── 404 for unknown API routes ───────────────────────────────────────────────
app.use("/api", (_req: Request, res: Response) => {
  res.status(404).json({ ok: false, error: { code: "not_found", message: "Route not found" } });
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const appErr = err instanceof AppError ? err : toAppError(err, { component: "http" });
  logger.error({ code: appErr.code, statusCode: appErr.statusCode, err: appErr.message }, "HTTP request error");
  captureError(err, { component: appErr.component });
  if (res.headersSent) return;
  res.status(appErr.statusCode).json({
    ok: false,
    error: {
      code: appErr.code,
      message: appErr.message,
    },
  });
});

// ── HTTP + WebSocket server ───────────────────────────────────────────────────
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

const wsConnectionsByIp = new Map<string, number>();
const WS_MAX_CONNECTIONS_PER_IP = 20;

wss.on("connection", (socket, req) => {
  const ip = req.socket.remoteAddress ?? "unknown";
  const current = wsConnectionsByIp.get(ip) ?? 0;
  if (current >= WS_MAX_CONNECTIONS_PER_IP) {
    logger.warn({ ip }, "WebSocket connection rejected: too many connections from IP");
    socket.close(1013, "Too many connections");
    return;
  }
  wsConnectionsByIp.set(ip, current + 1);
  socket.once("close", () => {
    const next = (wsConnectionsByIp.get(ip) ?? 1) - 1;
    if (next <= 0) wsConnectionsByIp.delete(ip);
    else wsConnectionsByIp.set(ip, next);
  });

  // Base is used only to parse the request URL; the first configured origin
  // is guaranteed non-empty by config validation.
  const reqUrl = req.url ? new URL(req.url, config.allowedOrigins[0]) : null;
  const token = reqUrl?.searchParams.get("token");

  let sessionId: string = crypto.randomUUID();
  let userId: string | undefined;

  if (token) {
    const verified = verifyWsToken(token);
    if (!verified) {
      logger.warn({ ip }, "WebSocket connection rejected: invalid auth token");
      socket.close(1008, "Invalid or expired auth token");
      return;
    }
    sessionId = verified.sessionId;
    userId = verified.userId;
  } else if (config.requireAuth) {
    logger.warn({ ip }, "WebSocket connection rejected: missing auth token");
    socket.close(1008, "Auth token required");
    return;
  }

  handleSession(socket, sessionId, ip, { userId });
});

// ── Start ─────────────────────────────────────────────────────────────────────
async function startServer(): Promise<void> {
  initErrorReporting();
  validateAuthConfig();
  await connectRedis();
  await connectDatabase();
  await startRetentionCleanup(config.dataRetentionDays);
  await initQueue();
  await initMcpTools();

  server.listen(config.port, config.host, () => {
    logger.info(`Server listening on http://${config.host}:${config.port}`);
  });
}

void startServer().catch((err) => {
  logger.fatal({ err }, "Server startup failed");
  captureError(err, { component: "startup" });
  process.exitCode = 1;
});

// ── Graceful shutdown & process error guards ──────────────────────────────────
let shuttingDown = false;
async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received — shutting down`);
  wss.close();
  await closeMcpClients();
  await closeQueue();
  await closeRedis();
  await closeDatabase();
  await flushErrorReporting();
  server.close(() => process.exit(exitCode));
  setTimeout(() => process.exit(exitCode), 5000).unref();
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    void shutdown(signal, 0);
  });
}

process.on("unhandledRejection", (reason) => {
  logger.error({ reason }, "Unhandled promise rejection");
  captureError(reason, { component: "process" });
});

process.on("uncaughtException", (err) => {
  logger.fatal({ err }, "Uncaught exception");
  captureError(err, { component: "process" });
  void shutdown("uncaughtException", 1);
});
