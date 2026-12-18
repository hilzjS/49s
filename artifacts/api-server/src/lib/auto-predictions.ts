/**
 * Automatic updates, on two cadences:
 *
 *   • `runDrawCheck` — every minute. While a prediction is "Awaiting draw", it
 *     quietly refreshes the latest results and matches the prediction as soon as
 *     the draw is recorded, then ensures the next draw's prediction exists.
 *   • `runDailyPredictionUpdate` — hourly. A recorded refresh plus a prediction
 *     guarantee, so predictions and results stay current even when nothing is
 *     pending.
 *
 * The live call is a single **flip-flop** prediction: the latest actual draw's
 * opposite session is the next target, generated only once that source draw is
 * recorded. It can never skip a draw whose result is missing, never predicts the
 * same session, and is idempotent (re-running without a new draw writes nothing).
 * Both cycles share a lock so they can never run (or generate) at the same time,
 * and every step is best-effort: a failure is logged and never crashes the server.
 */

import { db } from "@workspace/db";
import { DRAW_TIMES, uk49sPredictions, type DrawType } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { refreshLatestDrawsQuietly, updateLatestDraws } from "./ingestion-service";
import { resolvePendingPredictions } from "./prediction-service";
import { generateFlipFlopPrediction, warmSuperHybridPerformance } from "./superhybrid-service";
import { logger } from "./logger";

export interface DrawTypeUpdateResult {
  drawType: DrawType;
  predictionDate: string | null;
  generated: boolean;
  note: string | null;
}

export interface DailyUpdateReport {
  startedAt: string;
  finishedAt: string;
  /** True when another cycle was already running, so this one did nothing. */
  skipped: boolean;
  ingestionOk: boolean;
  results: DrawTypeUpdateResult[];
}

export interface DrawCheckReport {
  startedAt: string;
  finishedAt: string;
  /** True when another cycle was already running, so this one did nothing. */
  skipped: boolean;
  /** Predictions that were awaiting a draw when the check began. */
  pendingBefore: number;
  /** How many of them were resolved by a newly recorded draw. */
  matched: number;
  /** Still awaiting a draw afterwards (before the next prediction is added). */
  unresolved: number;
  /** Whether the latest results were refreshed from the source. */
  refreshed: boolean;
  results: DrawTypeUpdateResult[];
}

/**
 * Serialises the automatic cycles: the minute-by-minute awaiting-draw check and
 * the hourly full update both ingest and generate, and must never overlap.
 */
let cycleRunning = false;

export async function runDailyPredictionUpdate(): Promise<DailyUpdateReport> {
  const startedAt = new Date().toISOString();

  if (cycleRunning) {
    return { startedAt, finishedAt: startedAt, skipped: true, ingestionOk: false, results: [] };
  }
  cycleRunning = true;

  try {
    let ingestionOk = true;
    try {
      const ingestion = await updateLatestDraws();
      logger.info(
        { imported: ingestion.totalImported, skipped: ingestion.totalSkipped, rejected: ingestion.totalRejected },
        "Automatic update: latest results refreshed",
      );
    } catch (error) {
      ingestionOk = false;
      logger.error({ error }, "Automatic update: refreshing the latest results failed");
    }

    const resolution = await resolvePendingPredictions();
    logger.info(
      resolution,
      "Automatic update: pending predictions resolved against recorded draws",
    );
    const results = await runPredictionCycle();

    const report: DailyUpdateReport = {
      startedAt,
      finishedAt: new Date().toISOString(),
      skipped: false,
      ingestionOk,
      results,
    };

    logger.info(
      {
        ingestionOk,
        predictions: results.map((r) => ({ drawType: r.drawType, date: r.predictionDate, generated: r.generated, note: r.note })),
      },
      "Automatic update complete",
    );
    warmSuperHybridPerformance();

    return report;
  } finally {
    cycleRunning = false;
  }
}

/**
 * The every-minute **awaiting-draw check**.
 *
 * A stored prediction stays "pending" (shown as "Awaiting draw") until its
 * result is recorded. This runs on a one-minute timer so a newly published draw
 * is picked up almost immediately instead of waiting for the hourly update:
 *   1. if an awaited draw is due, quietly refresh the latest results;
 *   2. match every pending prediction against the draws now on record;
 *   3. ensure the next draw's prediction exists (idempotent).
 *
 * The refresh bypasses the scrape cache and writes no scrape-run audit row —
 * otherwise a per-minute poll would both miss the result for up to 15 minutes and
 * flood the scrape-run history.
 */
export async function runDrawCheck(): Promise<DrawCheckReport> {
  const startedAt = new Date().toISOString();

  if (cycleRunning) {
    return {
      startedAt,
      finishedAt: startedAt,
      skipped: true,
      pendingBefore: 0,
      matched: 0,
      unresolved: 0,
      refreshed: false,
      results: [],
    };
  }
  cycleRunning = true;

  try {
    const pending = await pendingPredictions();

    // Only hit the source once the awaited draw is actually due. Before that
    // there is nothing to find, and the hourly update keeps everything else
    // fresh — so we never hammer the source for the whole day.
    const due = pending.some((p) => drawDue(p.predictionDate, p.drawType));

    let refreshed = false;
    if (due) {
      try {
        const ingestion = await refreshLatestDrawsQuietly(true);
        refreshed = true;
        logger.info(
          { imported: ingestion.totalImported, rejected: ingestion.totalRejected },
          "Awaiting-draw check: latest results refreshed",
        );
      } catch (error) {
        logger.error({ error }, "Awaiting-draw check: refreshing the latest results failed");
      }
    }

    const resolution = await resolvePendingPredictions();
    logger.info(resolution, "Awaiting-draw check: matching complete");

    const results = await runPredictionCycle();

    const report: DrawCheckReport = {
      startedAt,
      finishedAt: new Date().toISOString(),
      skipped: false,
      pendingBefore: pending.length,
      matched: resolution.resolved,
      unresolved: resolution.unresolved,
      refreshed,
      results,
    };

    logger.info(
      {
        matched: resolution.resolved,
        unresolved: resolution.unresolved,
        refreshed,
        predictions: results.map((r) => ({ drawType: r.drawType, date: r.predictionDate, generated: r.generated })),
      },
      "Awaiting-draw check complete",
    );
    warmSuperHybridPerformance();

    return report;
  } finally {
    cycleRunning = false;
  }
}

/** Every prediction still awaiting a recorded draw. */
async function pendingPredictions(): Promise<{ id: number; drawType: DrawType; predictionDate: string }[]> {
  return db
    .select({
      id: uk49sPredictions.id,
      drawType: uk49sPredictions.drawType,
      predictionDate: uk49sPredictions.predictionDate,
    })
    .from(uk49sPredictions)
    .where(eq(uk49sPredictions.status, "pending"));
}

/**
 * Whether a pending prediction's draw time has passed, so a result is expected
 * now. Uses the app's canonical session times; the reference is UTC, so polling
 * simply starts up to an hour early in summer.
 */
function drawDue(predictionDate: string, drawType: DrawType): boolean {
  const trimmedDate = predictionDate.trim();
  const at = Date.parse(`${trimmedDate}T${DRAW_TIMES[drawType]}:00Z`);
  if (Number.isNaN(at)) return true; // unknown date → check anyway
  return at - 60 * 60 * 1000 <= Date.now();
}

/**
 * Generates the single **flip-flop** live prediction. Also used right after a
 * manual result refresh.
 *
 * The live call always predicts the session opposite the latest actual draw, and
 * only after that source draw is recorded — so a Teatime prediction is never
 * created before its day's Lunchtime result. It is idempotent: re-running without
 * a new draw writes nothing.
 */
export async function runPredictionCycle(): Promise<DrawTypeUpdateResult[]> {
  try {
    const outcome = await generateFlipFlopPrediction();
    return [
      {
        drawType: outcome.target?.drawType ?? "lunchtime",
        predictionDate: outcome.target?.targetDate ?? null,
        generated: outcome.success && outcome.created,
        note:
          outcome.error ??
          (outcome.created
            ? `Flip-flop call from ${outcome.source?.drawType} ${outcome.source?.drawDate}`
            : "Flip-flop call already exists for this target"),
      },
    ];
  } catch (error) {
    logger.error({ error }, "Automatic update: flip-flop prediction generation failed");
    return [
      {
        drawType: "lunchtime",
        predictionDate: null,
        generated: false,
        note: error instanceof Error ? error.message : String(error),
      },
    ];
  }
}
