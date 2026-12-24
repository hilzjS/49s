import { pool } from "@workspace/db";
import { logger } from "./lib/logger";
import { runDailyPredictionUpdate, runDrawCheck } from "./lib/auto-predictions";
import { maybeAutoApplyOnDrought, runTuningEvaluationIfStale } from "./lib/tuning-service";

/**
 * Long-running worker that hosts only the automatic jobs that Vercel serverless
 * cannot run: the hourly results refresh + prediction generation, the
 * minute-by-minute "awaiting draw" check, and the periodic Strategy 2
 * auto-tuner evaluation (suggest-only — it never changes the live config).
 * It listens on no port — the website stays on Vercel; this process just keeps
 * the shared database current.
 */

const AUTO_UPDATE_INTERVAL_MS = 60 * 60 * 1000;
const AUTO_UPDATE_INITIAL_DELAY_MS = 15 * 1000;
const DRAW_CHECK_INTERVAL_MS = 60 * 1000;
const DRAW_CHECK_INITIAL_DELAY_MS = 5 * 1000;
const TUNING_INTERVAL_MS = 6 * 60 * 60 * 1000;
const TUNING_INITIAL_DELAY_MS = 2 * 60 * 1000;

function safeAutoUpdate(): void {
  void runDailyPredictionUpdate().catch((error: unknown) => {
    // A failed update must never become an unhandled rejection and take the
    // worker down; it is retried on the next interval.
    logger.error({ error }, "Automatic draw/prediction update failed");
  });
}

function safeDrawCheck(): void {
  void runDrawCheck()
    .then(() => {
      // The auto-drought switch (Strategy 2 optimizer) stays inert until the
      // operator enables it: TUNING_AUTO_APPLY=true in the worker environment.
      if (process.env.TUNING_AUTO_APPLY === "true") {
        void maybeAutoApplyOnDrought().catch((error: unknown) => {
          logger.error({ error }, "Auto-drought check failed");
        });
      }
    })
    .catch((error: unknown) => {
      // Same rule: a failed check is logged and retried on the next minute.
      logger.error({ error }, "Awaiting-draw check failed");
    });
}

function safeTuning(): void {
  void runTuningEvaluationIfStale().catch((error: unknown) => {
    // A failed evaluation is logged; the next interval retries it.
    logger.error({ error }, "Strategy 2 tuning evaluation failed");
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
  setTimeout(safeTuning, TUNING_INITIAL_DELAY_MS);

  setInterval(safeDrawCheck, DRAW_CHECK_INTERVAL_MS);
  setInterval(safeAutoUpdate, AUTO_UPDATE_INTERVAL_MS);
  setInterval(safeTuning, TUNING_INTERVAL_MS);

  const shutdown = (signal: string): void => {
    logger.info({ signal }, "Shutting down");
    process.exit(0);
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  logger.info({ pid: process.pid }, "UK49s auto-jobs worker started");
}

void main();
