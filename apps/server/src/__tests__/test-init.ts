import { initDatabase } from "../db.js";
import { initRedis } from "../redis.js";
import { createMemoryRedisStore } from "./memoryRedisStore.js";
import { createMemorySessionRepository } from "./memoryRepository.js";

/**
 * Wires explicit in-memory test doubles. MUST be imported after
 * `./env-setup.js` (which sets required env fixtures without importing any
 * application code) and before any test body runs.
 * Production startup never calls this module.
 */
initDatabase(createMemorySessionRepository());
initRedis(createMemoryRedisStore());
