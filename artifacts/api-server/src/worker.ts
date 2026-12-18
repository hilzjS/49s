import { pool } from "@workspace/db";
import { logger } from "./lib/logger";
import { runDailyPredictionUpdate, runDrawCheck } from "./lib/auto-predictions";

/**
 * Long-running worker that hosts only the automatic jobs that Vercel serverless
 * cannot run: the hourly results refresh + prediction generation and the
 * minute-by-minute "awaiting draw" check. It listens on no port — the website
 * stays on Vercel; this process just keeps the shared database current.
 */

const AUTO_UPDATE_INTERVAL_MS = 60 * 60 * 1000;
const AUTO_UPDATE_INITIAL_DELAY_MS = 15 * 1000;
const DRAW_CHECK_INTERVAL_MS = 60 * 1000;
const DRAW_CHECK_INITIAL_DELAY_MS = 5 * 1000;

function safeAutoUpdate(): void {
  void runDailyPredictionUpdate().catch((error: unknown) => {
    // A failed update must never become an unhandled rejection and take the
    // worker down; it is retried on the next interval.
    logger.error({ error }, "Automatic draw/prediction update failed");
  });
}

function safeDrawCheck(): void {
  void runDrawCheck().catch((error: unknown) => {
    // Same rule: a failed check is logged and retried on the next minute.
    logger.error({ error }, "Awaiting-draw check failed");
  });
}

async function main(): Promise<void> {
  try {
    await pool.query("SELECT 1");
    logger.info("Database connection verified");
  } catch (error) {
    logger.error({ error }, "Database connection failed");
  }

  // Immediate first pass, then the regular intervals. Intervals are left
  // ref'd so they keep the process alive.
  safeDrawCheck();
  safeAutoUpdate();

  setInterval(safeDrawCheck, DRAW_CHECK_INTERVAL_MS);
  setInterval(safeAutoUpdate, AUTO_UPDATE_INTERVAL_MS);

  const shutdown = (signal: string): void => {
    logger.info({ signal }, "Shutting down");
    process.exit(0);
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  logger.info({ pid: process.pid }, "UK49s auto-jobs worker started");
}

void main();
