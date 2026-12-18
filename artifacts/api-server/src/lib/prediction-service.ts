/**
 * UK49s Prediction Service — storage and matching of stored predictions.
 *
 * Predictions are produced by the single SuperHybrid flip-flop engine
 * (`superhybrid-engine.ts` + `superhybrid-service.ts`). This module only reads
 * stored prediction rows and matches them against recorded draws; it contains no
 * engine or model-weight logic of its own.
 */

import { db } from "@workspace/db";
import {
  uk49sDraws,
  uk49sPredictions,
  drawToNumbers,
  countMainHits,
  isDrawnHit,
  deriveTwoPlusBonusLine,
  scoreTwoPlusBonusLine,
  type DrawType,
} from "@workspace/db/schema";
import { addDaysIso } from "@workspace/db/schema";
import { and, desc, eq } from "drizzle-orm";

/**
 * Derived 2+Bonus line: the top two engine-scored mains plus the stored
 * prediction's booster, settled strictly (both mains in the draw's 6 mains and
 * the exact booster). It is a read-only view and never alters the 4+1 call.
 */
export interface PredictionTwoPlusBonus {
  main: number[];
  booster: number;
  mainHits: number | null;
  boosterExact: boolean | null;
  hit: boolean | null;
}

function parseSupport(raw: unknown): { n: number; componentSupportCount: number; finalScore: number }[] | null {
  if (!Array.isArray(raw)) return null;
  const support: { n: number; componentSupportCount: number; finalScore: number }[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.n !== "number" || typeof record.finalScore !== "number") continue;
    support.push({
      n: record.n,
      componentSupportCount:
        typeof record.componentSupportCount === "number" ? record.componentSupportCount : 0,
      finalScore: record.finalScore,
    });
  }
  return support.length > 0 ? support : null;
}

export interface PredictionInfo {
  id: number;
  drawType: DrawType;
  predictionDate: string;
  predictedMain: number[];
  predictedBooster: number;
  modelConfigId: number | null;
  trainingCutoff: string;
  status: string;
  mainHits: number | null;
  boosterHit: boolean | null;
  actualMain: number[] | null;
  actualBooster: number | null;
  createdAt: Date;
  /** Producing strategy ("superhybrid" for flip-flop calls, null for legacy rows). */
  strategy: string | null;
  /** For a flip-flop call: the source draw's session and date. */
  sourceSession: DrawType | null;
  sourceDate: string | null;
  /** Derived top-2-mains + booster line and its strict result (null if no support). */
  twoPlusBonus: PredictionTwoPlusBonus | null;
}

/** Matches a pending prediction against its actual draw, when recorded. */
export async function matchPredictionWithResult(predictionId: number): Promise<boolean> {
  try {
    const prediction = await db
      .select({
        id: uk49sPredictions.id,
        drawType: uk49sPredictions.drawType,
        predictionDate: uk49sPredictions.predictionDate,
        predictedMain1: uk49sPredictions.predictedMain1,
        predictedMain2: uk49sPredictions.predictedMain2,
        predictedMain3: uk49sPredictions.predictedMain3,
        predictedMain4: uk49sPredictions.predictedMain4,
        predictedBooster: uk49sPredictions.predictedBooster,
      })
      .from(uk49sPredictions)
      .where(eq(uk49sPredictions.id, predictionId))
      .limit(1);

    if (prediction.length === 0) return false;
    const p = prediction[0];
    // Trim drawType and predictionDate to handle potential whitespace in database storage
    const trimmedDrawType = p.drawType.trim();
    if (trimmedDrawType !== "lunchtime" && trimmedDrawType !== "teatime") return false;
    const trimmedPredictionDate = p.predictionDate.trim();

    const actualDraw = await db
      .select()
      .from(uk49sDraws)
      .where(and(eq(uk49sDraws.drawDate, trimmedPredictionDate), eq(uk49sDraws.drawType, trimmedDrawType)))
      .limit(1);

    if (actualDraw.length === 0) return false;

    const draw = actualDraw[0];
    const actualMain = drawToNumbers(draw).main;
    const predictedMain = [p.predictedMain1, p.predictedMain2, p.predictedMain3, p.predictedMain4];
    const mainHits = countMainHits(predictedMain, actualMain, draw.boosterBall);
    const boosterHit = isDrawnHit(p.predictedBooster, actualMain, draw.boosterBall);

    await db
      .update(uk49sPredictions)
      .set({
        matchedDrawId: draw.id,
        actualMain1: actualMain[0],
        actualMain2: actualMain[1],
        actualMain3: actualMain[2],
        actualMain4: actualMain[3],
        actualMain5: actualMain[4],
        actualMain6: actualMain[5],
        actualBooster: draw.boosterBall,
        mainHits,
        boosterHit,
        status: "matched",
        updatedAt: new Date(),
      })
      .where(eq(uk49sPredictions.id, predictionId));
    return true;
  } catch (error) {
    // Log the error but don't throw because this is called from background processes
    console.warn({ error, predictionId }, "matchPredictionWithResult: failed to match prediction");
    return false;
  }
}

/**
 * Matches every prediction still awaiting a draw whose result is now recorded.
 * Called immediately after ingestion so a new draw resolves its prediction at
 * once instead of waiting for the next minute poll.
 */
export async function resolvePendingPredictions(): Promise<{ resolved: number; unresolved: number }> {
  const pending = await db
    .select({ id: uk49sPredictions.id })
    .from(uk49sPredictions)
    .where(eq(uk49sPredictions.status, "pending"));

  let resolved = 0;
  for (const entry of pending) {
    if (await matchPredictionWithResult(entry.id)) resolved += 1;
  }
  return { resolved, unresolved: pending.length - resolved };
}

export async function getPredictionInfo(predictionId: number): Promise<PredictionInfo | null> {
  try {
    const prediction = await db
      .select({
        id: uk49sPredictions.id,
        drawType: uk49sPredictions.drawType,
        predictionDate: uk49sPredictions.predictionDate,
        predictedMain1: uk49sPredictions.predictedMain1,
        predictedMain2: uk49sPredictions.predictedMain2,
        predictedMain3: uk49sPredictions.predictedMain3,
        predictedMain4: uk49sPredictions.predictedMain4,
        predictedBooster: uk49sPredictions.predictedBooster,
        modelConfigId: uk49sPredictions.modelConfigId,
        trainingCutoff: uk49sPredictions.trainingCutoff,
        status: uk49sPredictions.status,
        mainHits: uk49sPredictions.mainHits,
        boosterHit: uk49sPredictions.boosterHit,
        componentScores: uk49sPredictions.componentScores,
        actualMain1: uk49sPredictions.actualMain1,
        actualMain2: uk49sPredictions.actualMain2,
        actualMain3: uk49sPredictions.actualMain3,
        actualMain4: uk49sPredictions.actualMain4,
        actualMain5: uk49sPredictions.actualMain5,
        actualMain6: uk49sPredictions.actualMain6,
        actualBooster: uk49sPredictions.actualBooster,
        createdAt: uk49sPredictions.createdAt,
      })
      .from(uk49sPredictions)
      .where(eq(uk49sPredictions.id, predictionId))
      .limit(1);

    if (prediction.length === 0) return null;
    const p = prediction[0];
    // Trim drawType and predictionDate to handle potential whitespace in database storage
    const trimmedDrawType = p.drawType.trim();
    if (trimmedDrawType !== "lunchtime" && trimmedDrawType !== "teatime") return null;
    const trimmedPredictionDate = p.predictionDate.trim();

    const predictedMain = [p.predictedMain1, p.predictedMain2, p.predictedMain3, p.predictedMain4];
    const actualMain =
      p.actualMain1 != null &&
      p.actualMain2 != null &&
      p.actualMain3 != null &&
      p.actualMain4 != null &&
      p.actualMain5 != null &&
      p.actualMain6 != null
        ? [p.actualMain1, p.actualMain2, p.actualMain3, p.actualMain4, p.actualMain5, p.actualMain6]
        : null;

    // Provenance and support carried in the component-scores JSON (flip-flop
    // calls record the strategy, source draw and per-number support; legacy rows
    // have none).
    let strategy: string | null = null;
    let sourceSession: DrawType | null = null;
    let sourceDate: string | null = null;
    let twoPlusBonus: PredictionTwoPlusBonus | null = null;
    if (p.componentScores) {
      try {
        const meta = JSON.parse(p.componentScores) as {
          strategy?: string;
          source?: { drawType?: DrawType; drawDate?: string };
          support?: unknown;
        };
        strategy = typeof meta.strategy === "string" ? meta.strategy : null;
        if (meta.source?.drawType === "lunchtime" || meta.source?.drawType === "teatime") {
          sourceSession = meta.source.drawType;
        }
        if (typeof meta.source?.drawDate === "string") sourceDate = meta.source.drawDate;
        const support = parseSupport(meta.support);
        const line = deriveTwoPlusBonusLine(predictedMain, support, p.predictedBooster);
        if (line) {
          twoPlusBonus =
            actualMain && p.actualBooster != null
              ? scoreTwoPlusBonusLine(line, actualMain, p.actualBooster)
              : { ...line, mainHits: null, boosterExact: null, hit: null };
        }
      } catch {
        // Ignore unparseable metadata — the numbers are unaffected.
      }
    }

    return {
      id: p.id,
      drawType: trimmedDrawType,
      predictionDate: trimmedPredictionDate,
      predictedMain,
      predictedBooster: p.predictedBooster,
      modelConfigId: p.modelConfigId,
      trainingCutoff: p.trainingCutoff,
      status: p.status,
      mainHits: p.mainHits,
      boosterHit: p.boosterHit,
      actualMain,
      actualBooster: p.actualBooster,
      createdAt: p.createdAt,
      strategy,
      sourceSession,
      sourceDate,
      twoPlusBonus,
    };
  } catch (error) {
    // If the query fails (e.g. column missing from DB), return null instead of crashing
    console.warn({ error, predictionId }, "getPredictionInfo: DB query failed, returning null");
    return null;
  }
}

export async function getLatestPrediction(drawType: DrawType): Promise<PredictionInfo | null> {
  try {
    const prediction = await db
      .select({ id: uk49sPredictions.id })
      .from(uk49sPredictions)
      .where(eq(uk49sPredictions.drawType, drawType))
      .orderBy(desc(uk49sPredictions.predictionDate))
      .limit(1);

    if (prediction.length === 0) return null;
    return getPredictionInfo(prediction[0].id);
  } catch (error) {
    // If the query fails (e.g. column missing from DB), return null instead of crashing
    console.warn({ error, drawType }, "getLatestPrediction: DB query failed, returning null");
    return null;
  }
}

export async function getPredictionHistory(
  drawType: DrawType,
  limit = 50,
  offset = 0,
): Promise<PredictionInfo[]> {
  const predictions = await db
    .select({ id: uk49sPredictions.id })
    .from(uk49sPredictions)
    .where(eq(uk49sPredictions.drawType, drawType))
    .orderBy(desc(uk49sPredictions.predictionDate))
    .limit(limit)
    .offset(offset);

  const infos = await Promise.all(predictions.map((p) => getPredictionInfo(p.id)));
  return infos.filter((p): p is PredictionInfo => p !== null);
}

/**
 * Resolved (matched) predictions only, newest first. Used by public surfaces
 * such as the landing page so the current pending live call is never exposed.
 */
export async function getResolvedPredictionHistory(
  drawType: DrawType,
  limit = 5,
): Promise<PredictionInfo[]> {
  const predictions = await db
    .select({ id: uk49sPredictions.id })
    .from(uk49sPredictions)
    .where(and(eq(uk49sPredictions.drawType, drawType), eq(uk49sPredictions.status, "matched")))
    .orderBy(desc(uk49sPredictions.predictionDate))
    .limit(limit);

  const infos = await Promise.all(predictions.map((p) => getPredictionInfo(p.id)));
  return infos.filter((p): p is PredictionInfo => p !== null && p.actualMain !== null);
}

/**
 * Returns pending predictions whose flip-flop source draw has not been recorded
 * yet — i.e. predictions that are "stuck" awaiting a draw that hasn't been
 * published. A Teatime prediction for date D needs that day's Lunchtime; a
 * Lunchtime prediction for date D needs the previous day's Teatime.
 */
export async function getStuckPredictions(): Promise<PredictionInfo[]> {
  const pending = await db
    .select({ id: uk49sPredictions.id })
    .from(uk49sPredictions)
    .where(eq(uk49sPredictions.status, "pending"));

  if (pending.length === 0) return [];

  // Fetch all recorded draws to check which source draws exist.
  const recorded = await db
    .select({ drawDate: uk49sDraws.drawDate, drawType: uk49sDraws.drawType })
    .from(uk49sDraws);
  const recordedSet = new Set(recorded.map((d) => `${d.drawDate.trim()}|${d.drawType.trim()}`));

  const infos = await Promise.all(
    pending.map(async (p) => {
      const info = await getPredictionInfo(p.id);
      if (!info) return null;

      // Determine the required flip-flop source for this prediction.
      const sourceType: DrawType = info.drawType === "teatime" ? "lunchtime" : "teatime";
      const sourceDate =
        info.drawType === "teatime"
          ? info.predictionDate
          : addDaysIso(info.predictionDate, -1);

      return recordedSet.has(`${sourceDate.trim()}|${sourceType.trim()}`) ? null : info;
    }),
  );

  return infos.filter((p): p is PredictionInfo => p !== null);
}
