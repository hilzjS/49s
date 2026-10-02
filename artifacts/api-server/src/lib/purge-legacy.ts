/**
 * One-off data cleanup for the removed legacy engine.
 *
 * The app now has a single engine (the SuperHybrid flip-flop). Any rows created
 * by the removed engine — its optimizer runs/configs, its backtests, its
 * predictions and its model-config rows — are deleted here, FK-safe and
 * idempotently. SuperHybrid rows are always preserved:
 *
 *   • model configs whose `version` starts with `superhybrid-`
 *   • predictions whose `component_scores` records `"strategy":"superhybrid"`
 *
 * Running this on every boot is harmless once the legacy rows are gone.
 */

import { db } from "@workspace/db";
import {
  uk49sBacktestRuns,
  uk49sModelConfigs,
  uk49sOptimizerConfigs,
  uk49sOptimizerRuns,
  uk49sPredictions,
} from "@workspace/db/schema";
import { inArray, isNull, notLike, or } from "drizzle-orm";
import { logger } from "./logger";

const SUPERHYBRID_VERSION_PREFIX = "superhybrid-%";
const SUPERHYBRID_STRATEGY_TOKEN = '%"strategy":"superhybrid"%';

export async function purgeLegacyEngineData(): Promise<void> {
  try {
    // Dependants first so foreign keys stay satisfied.
    await db.delete(uk49sOptimizerConfigs);
    await db.delete(uk49sOptimizerRuns);
    await db.delete(uk49sBacktestRuns);

    // Detach any surviving prediction from a model config that is about to go.
    const legacyConfigs = db
      .select({ id: uk49sModelConfigs.id })
      .from(uk49sModelConfigs)
      .where(notLike(uk49sModelConfigs.version, SUPERHYBRID_VERSION_PREFIX));
    await db
      .update(uk49sPredictions)
      .set({ modelConfigId: null })
      .where(inArray(uk49sPredictions.modelConfigId, legacyConfigs));

    await db
      .delete(uk49sPredictions)
      .where(
        or(
          isNull(uk49sPredictions.componentScores),
          notLike(uk49sPredictions.componentScores, SUPERHYBRID_STRATEGY_TOKEN),
        ),
      );

    await db.delete(uk49sModelConfigs).where(notLike(uk49sModelConfigs.version, SUPERHYBRID_VERSION_PREFIX));

    logger.info("Purged legacy-engine data (kept SuperHybrid model configs and predictions)");
  } catch (error) {
    // A failed cleanup must never stop the server from booting.
    logger.error({ error }, "Legacy-engine data purge failed");
  }
}
