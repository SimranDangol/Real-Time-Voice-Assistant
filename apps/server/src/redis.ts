import { Redis } from "ioredis";
import { logger } from "./logger.js";
import { getConfig } from "./config.js";

/**
 * Redis access port. Production wires the ioredis implementation via
 * `connectRedis()`; unit tests wire an explicit in-memory fake from
 * `__tests__/`. There is no implicit in-memory fallback: using the store
 * before initialization throws, and a failed startup connection fails fast.
 */
export interface RedisStore {
  connect(): Promise<void>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  sadd(key: string, member: string): Promise<void>;
  srem(key: string, member: string): Promise<void>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<void>;
  quit(): Promise<void>;
}

const SESSION_TTL_SECONDS = 3_600;

let store: RedisStore | null = null;

export function initRedis(next: RedisStore): void {
  if (store !== null) {
    throw new Error("Redis store already initialized");
  }
  store = next;
}

function requireStore(): RedisStore {
  if (store === null) {
    throw new Error("Redis store not initialized. Call connectRedis() at startup before use.");
  }
  return store;
}

export function createIORedisStore(redisUrl: string): RedisStore {
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    connectTimeout: 5_000,
  });

  client.on("error", (err) => {
    logger.warn({ err: err.message }, "Redis connection error");
  });

  return {
    async connect(): Promise<void> {
      await client.ping();
    },
    async get(key) {
      return client.get(key);
    },
    async set(key, value, ttlSeconds) {
      await client.set(key, value, "EX", ttlSeconds);
    },
    async del(key) {
      await client.del(key);
    },
    async sadd(key, member) {
      await client.sadd(key, member);
    },
    async srem(key, member) {
      await client.srem(key, member);
    },
    async incr(key) {
      return client.incr(key);
    },
    async expire(key, seconds) {
      await client.expire(key, seconds);
    },
    async quit() {
      try {
        await client.quit();
      } catch {
        client.disconnect();
      }
    },
  };
}

/** Connects Redis and wires the store. Throws if Redis is unreachable. */
export async function connectRedis(): Promise<void> {
  const next = createIORedisStore(getConfig().redisUrl);
  await next.connect();
  initRedis(next);
  logger.info("Connected to Redis");
}

// ── Session Registry ──────────────────────────────────────────────────────────
export async function registerSession(
  sessionId: string,
  ip: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  const sessionData = {
    ip,
    startedAt: Date.now(),
    lastHeartbeat: Date.now(),
    instanceId: process.pid.toString(),
    ...metadata,
  };
  const client = requireStore();
  await client.set(`session:${sessionId}`, JSON.stringify(sessionData), SESSION_TTL_SECONDS);
  await client.sadd("active_sessions", sessionId);
}

export async function updateSessionHeartbeat(sessionId: string): Promise<void> {
  const client = requireStore();
  try {
    const data = await client.get(`session:${sessionId}`);
    if (data) {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      parsed.lastHeartbeat = Date.now();
      await client.set(`session:${sessionId}`, JSON.stringify(parsed), SESSION_TTL_SECONDS);
    }
  } catch (err) {
    // Heartbeat failure must not crash a live call; it is logged and the
    // next heartbeat retries. Startup/readiness still fail fast.
    logger.warn({ err: err instanceof Error ? err.message : String(err), sessionId }, "Redis heartbeat failed");
  }
}

export async function unregisterSession(sessionId: string): Promise<void> {
  const client = requireStore();
  await client.del(`session:${sessionId}`);
  await client.srem("active_sessions", sessionId);
}

// ── Rate Limiting ─────────────────────────────────────────────────────────────
/**
 * Fixed-window rate limiter backed by Redis counters.
 * Fails closed: any store error denies the request (production behavior in
 * every environment; the store is required infrastructure, not optional).
 * Returns { allowed, remaining }.
 */
export async function checkRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<{ allowed: boolean; remaining: number }> {
  const client = requireStore();
  const redisKey = `ratelimit:${key}`;
  try {
    const current = await client.incr(redisKey);
    if (current === 1) {
      await client.expire(redisKey, windowSeconds);
    }
    return { allowed: current <= limit, remaining: Math.max(0, limit - current) };
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err), key },
      "Redis rate-limit error; denying request (fail closed)",
    );
    return { allowed: false, remaining: 0 };
  }
}

// ── Short-Lived Tool Result Cache ─────────────────────────────────────────────
export async function getCachedToolResult(key: string): Promise<string | null> {
  const client = requireStore();
  try {
    return await client.get(`cache:tool:${key}`);
  } catch (err) {
    // A cache read failure is a cache miss, never an invented value.
    logger.warn({ err: err instanceof Error ? err.message : String(err), key }, "Redis cache read failed; treating as miss");
    return null;
  }
}

export async function setCachedToolResult(
  key: string,
  value: string,
  ttlSeconds: number,
): Promise<void> {
  const client = requireStore();
  try {
    await client.set(`cache:tool:${key}`, value, ttlSeconds);
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), key }, "Redis cache write failed; continuing without cache");
  }
}

export async function closeRedis(): Promise<void> {
  if (store !== null) {
    await store.quit();
    store = null;
  }
}
