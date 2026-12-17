import pino from "pino";
import fs from "node:fs";
import path from "node:path";
import { getConfig } from "./config.js";

const config = getConfig();

const logFilePath = path.resolve(config.logFilePath);

// Ensure log file directory exists
const logDir = path.dirname(logFilePath);
if (!fs.existsSync(logDir)) {
  fs.mkdirSync(logDir, { recursive: true });
}

// Write structured logs for latency reports and operational diagnostics.
const fileStream = fs.createWriteStream(logFilePath, { flags: "a" });

// Human-readable console output only in development; structured stdout in
// every other environment (staging/production/test log aggregation).
const consoleTransport =
  config.nodeEnv === "development"
    ? pino.transport({
        target: "pino-pretty",
        options: { colorize: true, translateTime: "HH:MM:ss", ignore: "pid,hostname" },
      })
    : process.stdout;

export const logger = pino(
  {
    level: config.logLevel,
  },
  pino.multistream([
    { stream: consoleTransport, level: config.logLevel },
    { stream: fileStream, level: config.logLevel },
  ]),
);
