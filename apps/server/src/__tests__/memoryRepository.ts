import type {
  ReminderDto,
  SessionDetailDto,
  SessionSummaryDto,
  UserDto,
} from "@voice-assistant/shared";
import type { PersistedSession, PersistedTurn, SessionRepository } from "../db.js";

/**
 * Explicit in-memory SessionRepository for unit tests only.
 * Production code always wires the Prisma/Postgres repository.
 */
export function createMemorySessionRepository(): SessionRepository {
  const sessions = new Map<string, SessionDetailDto & { userId?: string | null }>();
  const reminders: Array<ReminderDto & { userId: string }> = [];
  const users = new Map<string, UserDto & { passwordHash: string }>();

  function ensureSession(sessionId: string, startedAtMs: number, userId?: string | null): SessionDetailDto & { userId?: string | null } {
    const existing = sessions.get(sessionId);
    if (existing) {
      if (userId) existing.userId = userId;
      return existing;
    }
    const created: SessionDetailDto & { userId?: string | null } = {
      id: sessionId,
      title: null,
      preview: null,
      startedAt: new Date(startedAtMs).toISOString(),
      endedAt: null,
      durationMs: null,
      turnCount: 0,
      interruptedCount: 0,
      avgTtfaMs: null,
      transcripts: [],
      metrics: [],
      userId: userId ?? null,
    };
    sessions.set(sessionId, created);
    return created;
  }

  function refreshDerived(session: SessionDetailDto): void {
    session.turnCount = session.metrics.length;
    session.interruptedCount = session.metrics.filter((m) => m.interrupted).length;
    const valid = session.metrics
      .map((m) => m.ttfaMs)
      .filter((v): v is number => typeof v === "number" && v > 0);
    session.avgTtfaMs = valid.length ? Math.round(valid.reduce((a, b) => a + b, 0) / valid.length) : null;
    const firstUser = session.transcripts.find((t) => t.role === "user")?.content;
    session.title = firstUser ?? null;
    session.preview = firstUser ?? null;
  }

  function applyTurn(session: SessionDetailDto, turn: PersistedTurn): void {
    const nowIso = new Date().toISOString();
    session.transcripts = session.transcripts.filter((t) => t.turnId !== turn.turnId);
    if (turn.userText?.trim()) {
      session.transcripts.push({
        id: `${turn.turnId}-user`,
        turnId: turn.turnId,
        role: "user",
        content: turn.userText,
        interrupted: false,
        createdAt: nowIso,
      });
    }
    if (turn.assistantText?.trim()) {
      session.transcripts.push({
        id: `${turn.turnId}-assistant`,
        turnId: turn.turnId,
        role: "assistant",
        content: turn.assistantText,
        interrupted: turn.interrupted ?? false,
        createdAt: nowIso,
      });
    }
    session.metrics = session.metrics.filter((m) => m.turnId !== turn.turnId);
    session.metrics.push({
      id: `${turn.turnId}-metric`,
      turnId: turn.turnId,
      ttfaMs: turn.ttfaMs ?? null,
      llmFirstTokenMs: turn.llmFirstTokenMs ?? null,
      sentence1Ms: turn.sentence1Ms ?? null,
      totalLlmMs: turn.totalLlmMs ?? null,
      interrupted: turn.interrupted ?? false,
      createdAt: nowIso,
    });
    refreshDerived(session);
  }

  function toSummary(session: SessionDetailDto & { userId?: string | null }): SessionSummaryDto {
    const { transcripts: _t, metrics: _m, userId: _u, ...summary } = session as any;
    return summary;
  }

  function owned(session: SessionDetailDto & { userId?: string | null }, userId?: string) {
    return !userId || session.userId === userId;
  }

  return {
    async persistTurn(sessionId, _ip, startedAtMs, turn, userId) {
      applyTurn(ensureSession(sessionId, startedAtMs, userId), turn);
    },

    async persistSession(data: PersistedSession) {
      const session = ensureSession(data.sessionId, data.startedAtMs, data.userId);
      session.transcripts = [];
      session.metrics = [];
      for (const turn of data.turns) applyTurn(session, turn);
      session.endedAt = new Date(data.endedAtMs).toISOString();
      session.durationMs = data.durationMs;
      refreshDerived(session);
    },

    async listSessions(options) {
      const query = options.query?.toLowerCase();
      return Array.from(sessions.values())
        .filter((s) => owned(s, options.userId))
        .filter((s) => !query || s.transcripts.some((t) => t.content.toLowerCase().includes(query)))
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        .slice(options.offset, options.offset + options.limit)
        .map(toSummary);
    },

    async getSessionDetail(sessionId, userId) {
      const s = sessions.get(sessionId);
      if (!s || !owned(s, userId)) return null;
      const { userId: _u, ...rest } = s as any;
      return rest as SessionDetailDto;
    },

    async deleteSession(sessionId, userId) {
      const s = sessions.get(sessionId);
      if (!s || !owned(s, userId)) return false;
      return sessions.delete(sessionId);
    },

    async getTelemetrySummary(userId) {
      const all = Array.from(sessions.values()).filter((s) => owned(s, userId));
      const metrics = all.flatMap((s) => s.metrics);
      const ttfas = metrics
        .map((m) => m.ttfaMs)
        .filter((v): v is number => typeof v === "number" && v > 0)
        .sort((a, b) => a - b);
      const ttfts = metrics
        .map((m) => m.llmFirstTokenMs)
        .filter((v): v is number => typeof v === "number" && v > 0);
      const pct = (p: number) =>
        ttfas.length === 0
          ? null
          : ttfas[Math.min(ttfas.length - 1, Math.max(0, Math.ceil((p / 100) * ttfas.length) - 1))];
      return {
        totalSessions: all.length,
        totalTurns: metrics.length,
        interruptedTurns: metrics.filter((m) => m.interrupted).length,
        p50TtfaMs: pct(50),
        p95TtfaMs: pct(95),
        avgTtftMs: ttfts.length ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null,
      };
    },

    async listLatencyPoints(limit, userId) {
      const points = Array.from(sessions.values())
        .filter((s) => owned(s, userId))
        .flatMap((s) => s.metrics)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .slice(-limit)
        .map((m) => ({
          turnId: m.turnId,
          createdAt: m.createdAt,
          ttfaMs: m.ttfaMs,
          llmFirstTokenMs: m.llmFirstTokenMs,
          sentence1Ms: m.sentence1Ms,
        }));
      return points;
    },

    async createReminder(task, dueText, userId) {
      const reminder: ReminderDto & { userId: string } = {
        id: crypto.randomUUID(),
        task: task.trim(),
        dueText: dueText?.trim() ? dueText.trim() : null,
        completed: false,
        createdAt: new Date().toISOString(),
        userId,
      };
      reminders.unshift(reminder);
      const { userId: _u, ...dto } = reminder;
      return dto;
    },

    async listReminders(includeCompleted, limit, userId) {
      return reminders
        .filter((r) => r.userId === userId && (includeCompleted || !r.completed))
        .slice(0, limit)
        .map(({ userId: _u, ...dto }) => dto);
    },

    async completeReminder(id, userId) {
      const found = reminders.find((r) => r.id === id && r.userId === userId);
      if (!found) return null;
      found.completed = true;
      const { userId: _u, ...dto } = found;
      return dto;
    },

    async createUser(email, passwordHash, name) {
      const normalized = email.toLowerCase().trim();
      if ([...users.values()].some((u) => u.email === normalized)) {
        throw new Error("UNIQUE_CONSTRAINT");
      }
      const user: UserDto & { passwordHash: string } = {
        id: crypto.randomUUID(),
        email: normalized,
        name: name?.trim() || null,
        passwordHash,
      };
      users.set(user.id, user);
      return user;
    },

    async findUserByEmail(email) {
      const normalized = email.toLowerCase().trim();
      return [...users.values()].find((u) => u.email === normalized) ?? null;
    },

    async findUserById(id) {
      const u = users.get(id);
      if (!u) return null;
      return { id: u.id, email: u.email, name: u.name };
    },

    async purgeExpiredSessions(retentionDays) {
      const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
      let deleted = 0;
      for (const [id, session] of sessions) {
        if (session.endedAt && new Date(session.endedAt).getTime() < cutoff) {
          sessions.delete(id);
          deleted += 1;
        }
      }
      return deleted;
    },

    async close(): Promise<void> {},
  };
}
