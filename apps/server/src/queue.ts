import { Queue, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";
import { logger } from "./logger.js";
import { persistSession, type PersistedSession } from "./db.js";
import { captureError } from "./sentry.js";
import { getConfig } from "./config.js";

export interface TurnSummary {
  turnId: string;
  userText?: string;
  assistantText?: string;
  ttfaMs?: number | null;
  llmFirstTokenMs?: number | null;
  sentence1Ms?: number | null;
  totalLlmMs?: number | null;
  interrupted?: boolean;
}

export interface PostCallJobData extends PersistedSession {
  turnCount: number;
  userId?: string;
}

const QUEUE_NAME = "post-call-summary";
let postCallQueue: Queue<PostCallJobData> | null = null;
let postCallWorker: Worker<PostCallJobData> | null = null;

async function processPostCallSummary(data: PostCallJobData): Promise<void> {
  await persistSession(data);

  const validTtfas = data.turns
    .map((turn) => turn.ttfaMs)
    .filter((ttfa): ttfa is number => typeof ttfa === "number" && ttfa > 0);
  const avgTtfa = validTtfas.length
    ? Math.round(validTtfas.reduce((total, ttfa) => total + ttfa, 0) / validTtfas.length)
    : null;

  logger.info(
    {
      sessionId: data.sessionId,
      durationSeconds: Math.round(data.durationMs / 1000),
      turnCount: data.turnCount,
      avgTtfa,
      interruptedTurns: data.turns.filter((turn) => turn.interrupted).length,
    },
    "Processed post-call summary",
  );
}

function createBullMqConnection(redisUrl: string): Redis {
  // BullMQ requires maxRetriesPerRequest: null on its connections.
  return new Redis(redisUrl, { maxRetriesPerRequest: null, connectTimeout: 5_000 });
}

/**
 * Initializes the BullMQ queue and worker against the required Redis.
 * Throws on connection failure — startup must not silently degrade to
 * inline execution.
 */
export async function initQueue(): Promise<void> {
  const redisUrl = getConfig().redisUrl;
  const queueConnection = createBullMqConnection(redisUrl);
  const workerConnection = createBullMqConnection(redisUrl);

  await queueConnection.ping();

  postCallQueue = new Queue<PostCallJobData>(QUEUE_NAME, { connection: queueConnection });
  postCallWorker = new Worker<PostCallJobData>(
    QUEUE_NAME,
    async (job: Job<PostCallJobData>) => {
      await processPostCallSummary(job.data);
      return { processedAt: new Date().toISOString() };
    },
    { connection: workerConnection },
  );

  postCallWorker.on("failed", (job, err) => {
    logger.error({ jobId: job?.id, err }, "Post-call summary job failed");
    captureError(err, { component: "post-call-queue" });
  });

  logger.info("BullMQ post-call queue initialized");
}

export async function enqueuePostCallSummary(data: PostCallJobData): Promise<void> {
  if (postCallQueue === null) {
    throw new Error("Post-call queue not initialized. Call initQueue() at startup before use.");
  }
  await postCallQueue.add("summarize", data, {
    attempts: 2,
    backoff: { type: "exponential", delay: 1000 },
    removeOnComplete: 100,
    removeOnFail: 500,
  });
}

export async function closeQueue(): Promise<void> {
  if (postCallWorker) {
    await postCallWorker.close();
    postCallWorker = null;
  }
  if (postCallQueue) {
    await postCallQueue.close();
    postCallQueue = null;
  }
}
