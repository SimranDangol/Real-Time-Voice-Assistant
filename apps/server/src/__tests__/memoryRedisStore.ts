import type { RedisStore } from "../redis.js";

/**
 * Explicit in-memory RedisStore fake for unit tests only.
 * Production code never selects this implementation.
 */
export function createMemoryRedisStore(): RedisStore {
  const values = new Map<string, { value: string; expiresAt: number }>();
  const sets = new Map<string, Set<string>>();
  const counters = new Map<string, { value: number; expiresAt: number }>();

  const alive = (expiresAt: number) => expiresAt > Date.now();

  return {
    async connect(): Promise<void> {},
    async get(key) {
      const entry = values.get(key);
      if (!entry) return null;
      if (!alive(entry.expiresAt)) {
        values.delete(key);
        return null;
      }
      return entry.value;
    },
    async set(key, value, ttlSeconds) {
      values.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
    },
    async del(key) {
      values.delete(key);
      counters.delete(key);
      sets.delete(key);
    },
    async sadd(key, member) {
      const set = sets.get(key) ?? new Set<string>();
      set.add(member);
      sets.set(key, set);
    },
    async srem(key, member) {
      sets.get(key)?.delete(member);
    },
    async incr(key) {
      const existing = counters.get(key);
      if (!existing || !alive(existing.expiresAt)) {
        counters.set(key, { value: 1, expiresAt: Number.MAX_SAFE_INTEGER });
        return 1;
      }
      existing.value += 1;
      return existing.value;
    },
    async expire(key, seconds) {
      const expiresAt = Date.now() + seconds * 1000;
      const counter = counters.get(key);
      if (counter) counter.expiresAt = expiresAt;
      const entry = values.get(key);
      if (entry) entry.expiresAt = expiresAt;
    },
    async quit(): Promise<void> {},
  };
}
