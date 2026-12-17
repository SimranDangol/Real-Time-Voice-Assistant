import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import type {
  LatencyPointDto,
  ReminderDto,
  SessionDetailDto,
  SessionSummaryDto,
  TelemetrySummaryDto,
  TranscriptDto,
  TurnMetricDto,
  UserDto,
} from "@voice-assistant/shared";
import { logger } from "./logger.js";
import { getConfig } from "./config.js";

export interface PersistedTurn {
  turnId: string;
  userText?: string;
  assistantText?: string;
  ttfaMs?: number | null;
  llmFirstTokenMs?: number | null;
  sentence1Ms?: number | null;
  totalLlmMs?: number | null;
  interrupted?: boolean;
}

export interface PersistedSession {
  sessionId: string;
  ip: string;
  startedAtMs: number;
  endedAtMs: number;
  durationMs: number;
  turns: PersistedTurn[];
  userId?: string | null;
}

export interface ListSessionsOptions {
  limit: number;
  offset: number;
  /** Case-insensitive substring matched against transcript content. */
  query?: string;
  userId?: string;
}

export interface SessionRepository {
  persistTurn(sessionId: string, ip: string, startedAtMs: number, turn: PersistedTurn, userId?: string | null): Promise<void>;
  persistSession(data: PersistedSession): Promise<void>;
  listSessions(options: ListSessionsOptions): Promise<SessionSummaryDto[]>;
  getSessionDetail(sessionId: string, userId?: string): Promise<SessionDetailDto | null>;
  deleteSession(sessionId: string, userId?: string): Promise<boolean>;
  getTelemetrySummary(userId?: string): Promise<TelemetrySummaryDto>;
  listLatencyPoints(limit: number, userId?: string): Promise<LatencyPointDto[]>;
  createReminder(task: string, dueText: string | null | undefined, userId: string): Promise<ReminderDto>;
  listReminders(includeCompleted: boolean, limit: number, userId: string): Promise<ReminderDto[]>;
  completeReminder(id: string, userId: string): Promise<ReminderDto | null>;
  createUser(email: string, passwordHash: string, name?: string | null): Promise<UserDto & { passwordHash: string }>;
  findUserByEmail(email: string): Promise<(UserDto & { passwordHash: string | null }) | null>;
  findUserById(id: string): Promise<UserDto | null>;
  purgeExpiredSessions(retentionDays: number): Promise<number>;
  close(): Promise<void>;
}

let repository: SessionRepository | null = null;

export function initDatabase(repo: SessionRepository): void {
  if (repository !== null) {
    throw new Error("Database repository already initialized");
  }
  repository = repo;
}

function requireRepository(): SessionRepository {
  if (repository === null) {
    throw new Error(
      "Database repository not initialized. Call initDatabase() (via connectDatabase at startup) before use.",
    );
  }
  return repository;
}

export function persistTurn(
  sessionId: string,
  ip: string,
  startedAtMs: number,
  turn: PersistedTurn,
  userId?: string | null,
): Promise<void> {
  return requireRepository().persistTurn(sessionId, ip, startedAtMs, turn, userId);
}

export function persistSession(data: PersistedSession): Promise<void> {
  return requireRepository().persistSession(data);
}

export function listSessions(options: ListSessionsOptions): Promise<SessionSummaryDto[]> {
  return requireRepository().listSessions(options);
}

export function getSessionDetail(sessionId: string, userId?: string): Promise<SessionDetailDto | null> {
  return requireRepository().getSessionDetail(sessionId, userId);
}

export function deleteSession(sessionId: string, userId?: string): Promise<boolean> {
  return requireRepository().deleteSession(sessionId, userId);
}

export function getTelemetrySummary(userId?: string): Promise<TelemetrySummaryDto> {
  return requireRepository().getTelemetrySummary(userId);
}

export function listLatencyPoints(limit: number, userId?: string): Promise<LatencyPointDto[]> {
  return requireRepository().listLatencyPoints(limit, userId);
}

export function createReminder(task: string, dueText: string | null | undefined, userId: string): Promise<ReminderDto> {
  return requireRepository().createReminder(task, dueText, userId);
}

export function listReminders(includeCompleted: boolean, limit: number, userId: string): Promise<ReminderDto[]> {
  return requireRepository().listReminders(includeCompleted, limit, userId);
}

export function completeReminder(id: string, userId: string): Promise<ReminderDto | null> {
  return requireRepository().completeReminder(id, userId);
}

export function createUser(email: string, passwordHash: string, name?: string | null) {
  return requireRepository().createUser(email, passwordHash, name);
}
export function findUserByEmail(email: string) {
  return requireRepository().findUserByEmail(email);
}
export function findUserById(id: string) {
  return requireRepository().findUserById(id);
}

export function purgeExpiredSessions(retentionDays: number): Promise<number> {
  return requireRepository().purgeExpiredSessions(retentionDays);
}

const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const TELEMETRY_METRIC_SAMPLE = 500;
const TITLE_MAX_CHARS = 120;
const PREVIEW_MAX_CHARS = 160;

let retentionTimer: NodeJS.Timeout | null = null;

export async function startRetentionCleanup(retentionDays: number): Promise<void> {
  const repo = requireRepository();
  await repo.purgeExpiredSessions(retentionDays);
  retentionTimer = setInterval(() => {
    void repo.purgeExpiredSessions(retentionDays).catch((error) => {
      logger.error({ err: error instanceof Error ? error.message : String(error) }, "Retention cleanup failed");
    });
  }, RETENTION_INTERVAL_MS);
  retentionTimer.unref();
}

export async function closeDatabase(): Promise<void> {
  if (retentionTimer) {
    clearInterval(retentionTimer);
    retentionTimer = null;
  }
  if (repository !== null) {
    await repository.close();
    repository = null;
  }
}

/** Connects Postgres and wires the Prisma repository. Fails fast on error. */
export async function connectDatabase(): Promise<void> {
  const repo = createPrismaSessionRepository(getConfig().databaseUrl);
  await repo.connect();
  initDatabase(repo);
  logger.info("Connected to Postgres");
}

interface TranscriptRow {
  sessionId: string;
  turnId: string;
  role: string;
  content: string;
  interrupted: boolean;
}

function buildTurnTranscriptRows(turn: PersistedTurn): Array<Omit<TranscriptRow, "sessionId">> {
  const rows: Array<Omit<TranscriptRow, "sessionId">> = [];
  if (turn.userText?.trim()) {
    rows.push({ turnId: turn.turnId, role: "user", content: turn.userText, interrupted: false });
  }
  if (turn.assistantText?.trim()) {
    rows.push({
      turnId: turn.turnId,
      role: "assistant",
      content: turn.assistantText,
      interrupted: turn.interrupted ?? false,
    });
  }
  return rows;
}

function computePercentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

function titlePreview(firstUserContent: string | undefined): { title: string | null; preview: string | null } {
  if (firstUserContent === undefined) return { title: null, preview: null };
  return {
    title: truncate(firstUserContent, TITLE_MAX_CHARS),
    preview: truncate(firstUserContent, PREVIEW_MAX_CHARS),
  };
}

function avgTtfa(metrics: Array<{ ttfaMs: number | null }>): number | null {
  const valid = metrics.map((m) => m.ttfaMs).filter((v): v is number => typeof v === "number" && v > 0);
  return valid.length ? Math.round(valid.reduce((a, b) => a + b, 0) / valid.length) : null;
}

export interface PrismaSessionRepository extends SessionRepository {
  connect(): Promise<void>;
}

export function createPrismaSessionRepository(databaseUrl: string): PrismaSessionRepository {
  const adapter = new PrismaPg({ connectionString: databaseUrl });
  const prisma = new PrismaClient({ adapter });

  return {
    async connect(): Promise<void> {
      await prisma.$connect();
    },

    async persistTurn(sessionId, ip, startedAtMs, turn, userId) {
      const transcriptRows = buildTurnTranscriptRows(turn).map((row) => ({ ...row, sessionId }));

      await prisma.$transaction(async (transaction) => {
        await transaction.session.upsert({
          where: { id: sessionId },
          create: { id: sessionId, ip, startedAt: new Date(startedAtMs), userId: userId ?? null },
          update: userId ? { userId } : {},
        });

        await transaction.transcript.deleteMany({ where: { sessionId, turnId: turn.turnId } });
        if (transcriptRows.length > 0) {
          await transaction.transcript.createMany({ data: transcriptRows });
        }

        await transaction.turnMetric.deleteMany({ where: { sessionId, turnId: turn.turnId } });
        await transaction.turnMetric.create({
          data: {
            sessionId,
            turnId: turn.turnId,
            ttfaMs: turn.ttfaMs ?? null,
            llmFirstTokenMs: turn.llmFirstTokenMs ?? null,
            sentence1Ms: turn.sentence1Ms ?? null,
            totalLlmMs: turn.totalLlmMs ?? null,
            interrupted: turn.interrupted ?? false,
          },
        });
      });
    },

    async persistSession(data) {
      const transcriptRows = data.turns.flatMap((turn) =>
        buildTurnTranscriptRows(turn).map((row) => ({ ...row, sessionId: data.sessionId })),
      );
      const metricRows = data.turns.map((turn) => ({
        sessionId: data.sessionId,
        turnId: turn.turnId,
        ttfaMs: turn.ttfaMs ?? null,
        llmFirstTokenMs: turn.llmFirstTokenMs ?? null,
        sentence1Ms: turn.sentence1Ms ?? null,
        totalLlmMs: turn.totalLlmMs ?? null,
        interrupted: turn.interrupted ?? false,
      }));

      await prisma.$transaction(async (transaction) => {
        await transaction.session.upsert({
          where: { id: data.sessionId },
          create: {
            id: data.sessionId,
            ip: data.ip,
            startedAt: new Date(data.startedAtMs),
            endedAt: new Date(data.endedAtMs),
            durationMs: data.durationMs,
            userId: data.userId ?? null,
          },
          update: {
            ip: data.ip,
            startedAt: new Date(data.startedAtMs),
            endedAt: new Date(data.endedAtMs),
            durationMs: data.durationMs,
            ...(data.userId ? { userId: data.userId } : {}),
          },
        });

        await transaction.transcript.deleteMany({ where: { sessionId: data.sessionId } });
        if (transcriptRows.length > 0) {
          await transaction.transcript.createMany({ data: transcriptRows });
        }

        await transaction.turnMetric.deleteMany({ where: { sessionId: data.sessionId } });
        if (metricRows.length > 0) {
          await transaction.turnMetric.createMany({ data: metricRows });
        }
      });
    },

    async listSessions(options) {
      const sessions = await prisma.session.findMany({
        where: {
          ...(options.userId ? { userId: options.userId } : {}),
          ...(options.query
            ? { transcripts: { some: { content: { contains: options.query, mode: "insensitive" } } } }
            : {}),
        },
        take: options.limit,
        skip: options.offset,
        orderBy: { startedAt: "desc" },
        include: {
          metrics: { select: { ttfaMs: true, interrupted: true } },
          transcripts: {
            where: { role: "user" },
            orderBy: { createdAt: "asc" },
            take: 1,
            select: { content: true },
          },
        },
      });

      return sessions.map((s) => ({
        id: s.id,
        ...titlePreview(s.transcripts[0]?.content),
        startedAt: s.startedAt.toISOString(),
        endedAt: s.endedAt ? s.endedAt.toISOString() : null,
        durationMs: s.durationMs,
        turnCount: s.metrics.length,
        interruptedCount: s.metrics.filter((m) => m.interrupted).length,
        avgTtfaMs: avgTtfa(s.metrics),
      }));
    },

    async getSessionDetail(sessionId, userId) {
      const session = await prisma.session.findFirst({
        where: { id: sessionId, ...(userId ? { userId } : {}) },
        include: {
          transcripts: { orderBy: { createdAt: "asc" } },
          metrics: { orderBy: { createdAt: "asc" } },
        },
      });
      if (!session) return null;

      const firstUser = session.transcripts.find((t) => t.role === "user")?.content;
      return {
        id: session.id,
        ...titlePreview(firstUser),
        startedAt: session.startedAt.toISOString(),
        endedAt: session.endedAt ? session.endedAt.toISOString() : null,
        durationMs: session.durationMs,
        turnCount: session.metrics.length,
        interruptedCount: session.metrics.filter((m) => m.interrupted).length,
        avgTtfaMs: avgTtfa(session.metrics),
        transcripts: session.transcripts.map(
          (t): TranscriptDto => ({
            id: t.id,
            turnId: t.turnId,
            role: t.role,
            content: t.content,
            interrupted: t.interrupted,
            createdAt: t.createdAt.toISOString(),
          }),
        ),
        metrics: session.metrics.map(
          (m): TurnMetricDto => ({
            id: m.id,
            turnId: m.turnId,
            ttfaMs: m.ttfaMs,
            llmFirstTokenMs: m.llmFirstTokenMs,
            sentence1Ms: m.sentence1Ms,
            totalLlmMs: m.totalLlmMs,
            interrupted: m.interrupted,
            createdAt: m.createdAt.toISOString(),
          }),
        ),
      };
    },

    async deleteSession(sessionId, userId) {
      const result = await prisma.session.deleteMany({ where: { id: sessionId, ...(userId ? { userId } : {}) } });
      return result.count > 0;
    },

    async getTelemetrySummary(userId) {
      const whereSession = userId ? { userId } : undefined;
      const [totalSessions, metrics] = await Promise.all([
        prisma.session.count({ where: whereSession }),
        prisma.turnMetric.findMany({
          where: userId ? { session: { userId } } : undefined,
          take: TELEMETRY_METRIC_SAMPLE,
          orderBy: { createdAt: "desc" },
          select: { ttfaMs: true, llmFirstTokenMs: true, interrupted: true },
        }),
      ]);

      const ttfas = metrics
        .map((m) => m.ttfaMs)
        .filter((v): v is number => typeof v === "number" && v > 0)
        .sort((a, b) => a - b);
      const ttfts = metrics
        .map((m) => m.llmFirstTokenMs)
        .filter((v): v is number => typeof v === "number" && v > 0);

      return {
        totalSessions,
        totalTurns: metrics.length,
        interruptedTurns: metrics.filter((m) => m.interrupted).length,
        p50TtfaMs: computePercentile(ttfas, 50),
        p95TtfaMs: computePercentile(ttfas, 95),
        avgTtftMs: ttfts.length ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null,
      };
    },

    async listLatencyPoints(limit, userId) {
      const metrics = await prisma.turnMetric.findMany({
        where: userId ? { session: { userId } } : undefined,
        take: limit,
        orderBy: { createdAt: "desc" },
        select: { turnId: true, ttfaMs: true, llmFirstTokenMs: true, sentence1Ms: true, createdAt: true },
      });
      return metrics.reverse().map(
        (m): LatencyPointDto => ({
          turnId: m.turnId,
          createdAt: m.createdAt.toISOString(),
          ttfaMs: m.ttfaMs,
          llmFirstTokenMs: m.llmFirstTokenMs,
          sentence1Ms: m.sentence1Ms,
        }),
      );
    },

    async createReminder(task, dueText, userId) {
      const row = await prisma.reminder.create({
        data: {
          task: task.trim(),
          dueText: dueText?.trim() ? dueText.trim() : null,
          userId,
        },
      });
      return {
        id: row.id,
        task: row.task,
        dueText: row.dueText,
        completed: row.completed,
        createdAt: row.createdAt.toISOString(),
      };
    },

    async listReminders(includeCompleted, limit, userId) {
      const rows = await prisma.reminder.findMany({
        where: { userId, ...(includeCompleted ? {} : { completed: false }) },
        orderBy: { createdAt: "desc" },
        take: limit,
      });
      return rows.map((r) => ({
        id: r.id,
        task: r.task,
        dueText: r.dueText,
        completed: r.completed,
        createdAt: r.createdAt.toISOString(),
      }));
    },

    async completeReminder(id, userId) {
      const result = await prisma.reminder.updateMany({
        where: { id, userId },
        data: { completed: true },
      });
      if (result.count === 0) return null;
      const row = await prisma.reminder.findUnique({ where: { id } });
      if (!row || row.userId !== userId) return null;
      return {
        id: row.id,
        task: row.task,
        dueText: row.dueText,
        completed: row.completed,
        createdAt: row.createdAt.toISOString(),
      };
    },

    async createUser(email, passwordHash, name) {
      const row = await prisma.user.create({
        data: { email: email.toLowerCase().trim(), passwordHash, name: name?.trim() || null },
      });
      return { id: row.id, email: row.email, name: row.name, passwordHash: row.passwordHash ?? passwordHash };
    },

    async findUserByEmail(email) {
      const row = await prisma.user.findUnique({ where: { email: email.toLowerCase().trim() } });
      if (!row) return null;
      return { id: row.id, email: row.email, name: row.name, passwordHash: row.passwordHash };
    },

    async findUserById(id) {
      const row = await prisma.user.findUnique({ where: { id } });
      if (!row) return null;
      return { id: row.id, email: row.email, name: row.name };
    },

    async purgeExpiredSessions(retentionDays) {
      const cutoff = new Date(Date.now() - retentionDays * RETENTION_INTERVAL_MS);
      const result = await prisma.session.deleteMany({
        where: { endedAt: { not: null, lt: cutoff } },
      });
      if (result.count > 0) {
        logger.info({ deletedSessions: result.count, retentionDays }, "Purged expired session data");
      }
      return result.count;
    },

    async close() {
      await prisma.$disconnect();
    },
  };
}
