/**
 * SuperHybrid service — the DB-backed configuration and live flip-flop
 * prediction for the app's single prediction engine.
 *
 * Its config lives in its own `uk49s_model_configs` row (version
 * `superhybrid-v1`, strategy "superhybrid") and is identified by version, so
 * legacy engine rows are never mistaken for it.
 *
 * SuperHybrid weights are configured but never auto-optimised here.
 *
 * The live call follows the flip-flop cycle exactly:
 *   latest actual draw → opposite session → next valid date → prediction.
 * The requested target never drives source selection, and because the engine is
 * a pure function of (source, history, weights) the call is idempotent: running
 * it repeatedly without a new draw returns the identical prediction and cannot
 * create a duplicate.
 */

import { db } from "@workspace/db";
import {
  uk49sDraws,
  uk49sModelConfigs,
  uk49sPredictions,
  userSubscriptions,
  DEFAULT_SUPERHYBRID_WEIGHTS,
  SUPERHYBRID_STRATEGY,
  SUPERHYBRID_VERSION,
  SUPERHYBRID_WEIGHT_ORDER,
  buildSuperHybridPrediction,
  drawTimeFor,
  flipFlopSourceOf,
  flipFlopTargetOf,
  latestCompletedDraw,
  oppositeSession,
  sortChronological,
  toSessionDraws,
  flipFlopStats,
  computeFlipFlopStrength,
  runSuperHybridBacktestAsync,
  type Direction,
  type DrawType,
  type SessionDraw,
  type SuperHybridPrediction,
  type SuperHybridWeights,
  type SuperHybridExtendedConfig,
  type DEFAULT_EXTENDED_CONFIG,
  type SuperHybridRun,
  type AblationConfig,
  type AblationReport,
  type WalkForwardReport,
} from "@workspace/db/schema";
import { and, eq, gte } from "drizzle-orm";
import { getPredictionInfo, matchPredictionWithResult, type PredictionInfo } from "./prediction-service";
import { logger } from "./logger";

export interface SuperHybridConfig {
  /** null until the config row exists (defaults are still applied). */
  id: number | null;
  drawType: DrawType;
  strategy: typeof SUPERHYBRID_STRATEGY;
  version: string;
  weights: SuperHybridWeights;
  lookback: number;
  createdAt: Date | null;
}

export interface SuperHybridLivePrediction {
  /** The flip-flop target session — the opposite of the latest draw's session. */
  drawType: DrawType;
  targetDate: string;
  source: SuperHybridPrediction["source"];
  numbers: number[];
  bonus_numbers: number[];
  confidence: number;
  contributions: SuperHybridWeights;
  version: string;
  modelConfigId: number | null;
  /** Ready-made admin caption, e.g. "Predicting TEA — Source: LUNCH 2026-10-01". */
  sourceLabel: string;
  /** The complete flip-flop step, for transparency on the client. */
  cycle: { sourceSession: DrawType; sourceDate: string; targetSession: DrawType; targetDate: string };
  /** `${targetDate}|${targetSession}` — the natural dedupe key for this step. */
  cycleKey: string;
}

const SESSION_LABEL: Record<DrawType, string> = { lunchtime: "LUNCH", teatime: "TEA" };

// ---------------------------------------------------------------------------
// Free plan prediction limit enforcement
// ---------------------------------------------------------------------------

/** Maximum predictions a Free user may generate per rolling 7-day window. */
const FREE_PLAN_MAX_PREDICTIONS_PER_WEEK = 2;

/**
 * Returns the user's current plan from the subscriptions table.
 * Unknown users are treated as Free by default.
 * Admin users (specified in ADMIN_USER_IDS env var) have Pro access.
 */
async function getUserPlan(userId: string): Promise<"free" | "pro" | "vip"> {
  // Check if user is an admin via environment variable
  const adminUserIds = process.env.ADMIN_USER_IDS?.split(',').map(id => id.trim()) || [];
  if (adminUserIds.includes(userId)) {
    return "pro";
  }

  const row = await db
    .select({ planId: userSubscriptions.planId })
    .from(userSubscriptions)
    .where(eq(userSubscriptions.userId, userId))
    .limit(1);
  const planId = row[0]?.planId;
  if (planId === "pro" || planId === "vip") return planId as "pro" | "vip";
  return "free";
}

/**
 * Counts predictions the user created in the current rolling 7-day window.
 * Uses a strictly-inclusive window: any prediction older than 7 days is excluded.
 */
async function countUserPredictionsInWeek(userId: string): Promise<number> {
  const sevenDaysAgo = new Date();
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

  const rows = await db
    .select({ id: uk49sPredictions.id })
    .from(uk49sPredictions)
    .where(and(eq(uk49sPredictions.userId, userId), gte(uk49sPredictions.createdAt, sevenDaysAgo)));
  return rows.length;
}

/**
 * Determines whether the user is allowed to generate another prediction.
 * Free users are capped at 2 predictions per rolling 7-day window.
 * Pro/VIP users have no prediction cap.
 */
export async function checkPredictionLimit(userId: string): Promise<{ allowed: boolean; message: string | null }> {
  const plan = await getUserPlan(userId);
  if (plan !== "free") {
    return { allowed: true, message: null };
  }

  const used = await countUserPredictionsInWeek(userId);
  if (used >= FREE_PLAN_MAX_PREDICTIONS_PER_WEEK) {
    return {
      allowed: false,
      message: `Free plan limit reached: ${used} prediction${used === 1 ? "" : "s"} used this week. Upgrade to Pro or VIP for unlimited predictions.`,
    };
  }
  return { allowed: true, message: null };
}
// strategy reuses the current infrastructure rather than a new table).
function weightsToColumns(weights: SuperHybridWeights) {
  return {
    weightFrequency: weights.existingModel,
    weightRecency: weights.crossSession,
    weightHotCold: weights.frequency,
    weightGapAnalysis: weights.recency,
    weightPairs: weights.gap,
    weightTriples: weights.pair,
    weightConsecutive: weights.flipFlop,
    weightOddEven: weights.pattern,
  };
}

function parseWeights(description: string | null): SuperHybridWeights {
  if (!description) return DEFAULT_SUPERHYBRID_WEIGHTS;
  try {
    const parsed = JSON.parse(description) as { weights?: Partial<SuperHybridWeights> };
    const weights = { ...DEFAULT_SUPERHYBRID_WEIGHTS };
    for (const key of SUPERHYBRID_WEIGHT_ORDER) {
      const value = parsed.weights?.[key];
      if (typeof value === "number" && Number.isFinite(value)) weights[key] = value;
    }
    return weights;
  } catch {
    return DEFAULT_SUPERHYBRID_WEIGHTS;
  }
}

/** Parses the extended config from the model-config description JSON. */
function parseExtendedConfig(description: string | null): SuperHybridExtendedConfig {
  if (!description) return {
    weights: DEFAULT_SUPERHYBRID_WEIGHTS,
    directionWeights: {
      LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
    },
    flipFlopStrength: 1.0,
    enableFlipFlop: true,
    optimizationScore: { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 },
  };
  try {
    const parsed = JSON.parse(description) as {
      weights?: Partial<SuperHybridWeights>;
      directionWeights?: Partial<Record<Direction, Partial<SuperHybridWeights>>>;
      flipFlopStrength?: number;
      enableFlipFlop?: boolean;
      optimizationScore?: { bonus2?: number; bonus3?: number; bonus4?: number; penalty0?: number };
    };
    const weights = { ...DEFAULT_SUPERHYBRID_WEIGHTS };
    for (const key of SUPERHYBRID_WEIGHT_ORDER) {
      const value = parsed.weights?.[key];
      if (typeof value === "number" && Number.isFinite(value)) weights[key] = value;
    }
    const directionWeights: SuperHybridExtendedConfig["directionWeights"] = {
      LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
    };
    if (parsed.directionWeights) {
      for (const dir of ["LUNCH_TO_TEA", "TEA_TO_LUNCH"] as Direction[]) {
        const dw = parsed.directionWeights[dir];
        if (dw) {
          for (const key of SUPERHYBRID_WEIGHT_ORDER) {
            const value = dw[key];
            if (typeof value === "number" && Number.isFinite(value)) directionWeights[dir][key] = value;
          }
        }
      }
    }
    const flipFlopStrength =
      typeof parsed.flipFlopStrength === "number" && Number.isFinite(parsed.flipFlopStrength)
        ? Math.max(0, Math.min(1, parsed.flipFlopStrength))
        : 1.0;
    const enableFlipFlop = parsed.enableFlipFlop !== false;
    const optimizationScore = {
      bonus2: typeof parsed.optimizationScore?.bonus2 === "number" ? parsed.optimizationScore.bonus2 : 0.5,
      bonus3: typeof parsed.optimizationScore?.bonus3 === "number" ? parsed.optimizationScore.bonus3 : 1.0,
      bonus4: typeof parsed.optimizationScore?.bonus4 === "number" ? parsed.optimizationScore.bonus4 : 2.0,
      penalty0: typeof parsed.optimizationScore?.penalty0 === "number" ? parsed.optimizationScore.penalty0 : 0.3,
    };
    return { weights, directionWeights, flipFlopStrength, enableFlipFlop, optimizationScore };
  } catch {
    return {
      weights: DEFAULT_SUPERHYBRID_WEIGHTS,
      directionWeights: {
        LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
        TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      },
      flipFlopStrength: 1.0,
      enableFlipFlop: true,
      optimizationScore: { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 },
    };
  }
}

async function readRow(drawType: DrawType) {
  const rows = await db
    .select()
    .from(uk49sModelConfigs)
    .where(and(eq(uk49sModelConfigs.drawType, drawType), eq(uk49sModelConfigs.version, SUPERHYBRID_VERSION)))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Returns the SuperHybrid config for a session, creating its own (archived)
 * model-config record on first use. Never touches the active model.
 */
export async function getSuperHybridConfig(drawType: DrawType): Promise<SuperHybridConfig> {
  let row = await readRow(drawType);

  if (!row) {
    try {
      const [created] = await db
        .insert(uk49sModelConfigs)
        .values({
          drawType,
          version: SUPERHYBRID_VERSION,
          // Archived so it can never become the live/active model.
          status: "archived",
          strategy: SUPERHYBRID_STRATEGY,
          poolSize: 4,
          ...weightsToColumns(DEFAULT_SUPERHYBRID_WEIGHTS),
          lookbackWindow: 90,
          enforceDiversity: true,
          description: JSON.stringify({
            engine: SUPERHYBRID_STRATEGY,
            version: SUPERHYBRID_VERSION,
            weights: DEFAULT_SUPERHYBRID_WEIGHTS,
            note: "Flip-flop strategy (latest draw → opposite session). Weights are configured, not auto-optimised.",
          }),
        })
        .returning();
      row = created;
      logger.info({ drawType, modelConfigId: created.id }, "Created SuperHybrid model config");
    } catch (error) {
      // A concurrent request may have inserted it first; re-read rather than fail.
      logger.warn({ error, drawType }, "SuperHybrid config insert raced; re-reading");
      row = await readRow(drawType);
    }
  }

  return {
    id: row?.id ?? null,
    drawType,
    strategy: SUPERHYBRID_STRATEGY,
    version: row?.version ?? SUPERHYBRID_VERSION,
    weights: parseWeights(row?.description ?? null),
    lookback: row?.lookbackWindow ?? 90,
    createdAt: row?.createdAt ?? null,
  };
}

/**
 * Returns the extended SuperHybrid config for a session, including
 * direction-specific weights, conditional flip-flop, and optimization
 * coefficients. Creates the config row on first use if absent.
 */
export async function getSuperHybridExtendedConfig(drawType: DrawType): Promise<SuperHybridExtendedConfig> {
  let row = await readRow(drawType);

  if (!row) {
    try {
      const [created] = await db
        .insert(uk49sModelConfigs)
        .values({
          drawType,
          version: SUPERHYBRID_VERSION,
          status: "archived",
          strategy: SUPERHYBRID_STRATEGY,
          poolSize: 4,
          ...weightsToColumns(DEFAULT_SUPERHYBRID_WEIGHTS),
          lookbackWindow: 90,
          enforceDiversity: true,
          description: JSON.stringify({
            engine: SUPERHYBRID_STRATEGY,
            version: SUPERHYBRID_VERSION,
            weights: DEFAULT_SUPERHYBRID_WEIGHTS,
            directionWeights: {
              LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
              TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
            },
            flipFlopStrength: 1.0,
            enableFlipFlop: true,
            optimizationScore: { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 },
            note: "Extended SuperHybrid config with direction-specific weights and conditional flip-flop.",
          }),
        })
        .returning();
      row = created;
      logger.info({ drawType, modelConfigId: created.id }, "Created extended SuperHybrid model config");
    } catch (error) {
      logger.warn({ error, drawType }, "Extended SuperHybrid config insert raced; re-reading");
      row = await readRow(drawType);
    }
  }

  const config = parseExtendedConfig(row?.description ?? null);
  // Defensive: ensure directionWeights always has both directions
  if (!config.directionWeights) {
    config.directionWeights = {
      LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
    };
  }
  return config;
}

/**
 * The single live flip-flop prediction. The chronologically latest actual draw
 * is resolved from the database first; its session determines the opposite
 * target session and the next valid target date. The requested target is never
 * used to pick the source.
 */
export async function getSuperHybridNextPrediction(): Promise<
  { ok: true; prediction: SuperHybridLivePrediction } | { ok: false; error: string }
> {
  const draws = await db.select().from(uk49sDraws);
  if (draws.length === 0) return { ok: false, error: "No draws are recorded yet." };

  const allAsc = sortChronological(toSessionDraws(draws));
  const source = latestCompletedDraw(allAsc);
  if (!source) return { ok: false, error: "No draws are recorded yet." };

  // Latest draw → opposite target session → next valid date for that session.
  const { targetType, targetDate } = flipFlopTargetOf(source);
  const targetKey = `${targetDate}T${drawTimeFor(targetType)}`;
  // Only draws strictly before the target are eligible, exactly like the backtest.
  const before = allAsc.filter((draw) => `${draw.draw_date}T${draw.draw_time}` < targetKey);

  const extendedConfig = await getSuperHybridExtendedConfig(targetType);
    // Defensive: ensure directionWeights always has both directions
    const directionWeights = extendedConfig.directionWeights ?? {
      LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
    };
    const direction = targetType === "teatime" ? "LUNCH_TO_TEA" : "TEA_TO_LUNCH";
    const weights = directionWeights[direction];

  const prediction = buildSuperHybridPrediction({
    before,
    targetType,
    targetDate,
    weights,
    extendedConfig,
  });

  if (!prediction) {
    const hasSourceHistory = before.some((draw) => draw.drawType === oppositeSession(targetType));
    return {
      ok: false,
      error: hasSourceHistory
        ? `Not enough history to build a ${SESSION_LABEL[targetType]} prediction (need at least 20 prior draws).`
        : `No previous ${SESSION_LABEL[oppositeSession(targetType)]} history available for ${SESSION_LABEL[targetType]} prediction.`,
    };
  }

  return {
    ok: true,
    prediction: {
      drawType: targetType,
      targetDate,
      source: prediction.source,
      numbers: prediction.numbers,
      bonus_numbers: prediction.bonus_numbers,
      confidence: prediction.confidence,
      contributions: prediction.contributions,
      version: SUPERHYBRID_VERSION,
      modelConfigId: null,
      sourceLabel: `Predicting ${SESSION_LABEL[targetType]} — Source: ${SESSION_LABEL[prediction.source.drawType]} ${prediction.source.draw_date}`,
      cycle: {
        sourceSession: source.drawType,
        sourceDate: source.draw_date,
        targetSession: targetType,
        targetDate,
      },
      cycleKey: `${targetDate}|${targetType}`,
    },
  };
}

// ---------------------------------------------------------------------------
// Flip-flop live generation (the automatic prediction cycle)
// ---------------------------------------------------------------------------

/** Whether a stored prediction was produced by the flip-flop strategy. */
function isFlipFlopRow(componentScores: string | null): boolean {
  if (!componentScores) return false;
  try {
    return (JSON.parse(componentScores) as { strategy?: string }).strategy === SUPERHYBRID_STRATEGY;
  } catch {
    return false;
  }
}

/**
 * Deletes any *pending* prediction that was created before its flip-flop source
 * draw was recorded — e.g. a Teatime prediction for a day whose Lunchtime draw
 * has not been published yet. Such a row is premature by construction: the
 * flip-flop can only predict the session opposite the latest actual draw, after
 * that draw exists. Matched (historical) rows are never touched.
 */
async function removePrematurePendingPredictions(allAsc: SessionDraw[]): Promise<number> {
  const pending = await db
    .select({
      id: uk49sPredictions.id,
      drawType: uk49sPredictions.drawType,
      predictionDate: uk49sPredictions.predictionDate,
    })
    .from(uk49sPredictions)
    .where(eq(uk49sPredictions.status, "pending"));

  if (pending.length === 0) return 0;

  const recorded = new Set(allAsc.map((draw) => `${draw.draw_date.trim()}|${draw.drawType.trim()}`));
  const premature = pending.filter((p) => {
    // Teatime on date D needs that day's Lunchtime; Lunchtime on date D needs
    // the previous day's Teatime.
    const { sourceType, sourceDate } = flipFlopSourceOf(p.drawType.trim(), p.predictionDate.trim());
    return !recorded.has(`${sourceDate.trim()}|${sourceType.trim()}`);
  });

  for (const row of premature) {
    await db.delete(uk49sPredictions).where(eq(uk49sPredictions.id, row.id));
    logger.warn(
      { predictionId: row.id, drawType: row.drawType, predictionDate: row.predictionDate },
      "Removed a premature prediction (its flip-flop source draw was not recorded)",
    );
  }
  return premature.length;
}

export interface FlipFlopOutcome {
  success: boolean;
  /** True when a new row was written (or an existing one corrected). */
  created: boolean;
  target: { drawType: DrawType; targetDate: string } | null;
  source: { drawType: DrawType; drawDate: string } | null;
  prediction: PredictionInfo | null;
  removedPremature: number;
  error?: string;
}

/**
 * The automatic prediction cycle's single step.
 *
 * 1. Resolve the chronologically latest actual draw.
 * 2. The opposite session is the next target; its date is the next valid date.
 * 3. Drop any premature pending prediction whose source draw is not recorded.
 * 4. If a prediction already exists for that exact target, keep it (never a
 *    duplicate); otherwise generate exactly one flip-flop prediction and store
 *    it. Running repeatedly without a new draw changes nothing.
 *
 * @param userId - Optional user ID for Free-plan prediction-limit enforcement.
 *                 When provided, the function checks the user's plan and
 *                 rejects the request if the Free plan's 2-predictions-per-week
 *                 limit has been reached.
 */
export async function generateFlipFlopPrediction(userId?: string): Promise<FlipFlopOutcome> {
  // Enforce Free-plan prediction limit when a user is specified.
  if (userId) {
    const limitCheck = await checkPredictionLimit(userId);
    if (!limitCheck.allowed) {
      return {
        success: false,
        created: false,
        target: null,
        source: null,
        prediction: null,
        removedPremature: 0,
        error: limitCheck.message ?? "Prediction limit reached.",
      };
    }
  }

  const base: Omit<FlipFlopOutcome, "error"> = {
    success: false,
    created: false,
    target: null,
    source: null,
    prediction: null,
    removedPremature: 0,
  };

  const draws = await db.select().from(uk49sDraws);
  if (draws.length === 0) return { ...base, error: "No draws are recorded yet." };

  const allAsc = sortChronological(toSessionDraws(draws));
  const source = latestCompletedDraw(allAsc);
  if (!source) return { ...base, error: "No draws are recorded yet." };

  // Latest draw → opposite target session → next valid date for that session.
  const { targetType, targetDate } = flipFlopTargetOf(source);
  const target = { drawType: targetType, targetDate };
  const sourceRef = { drawType: source.drawType, drawDate: source.draw_date };

  const removedPremature = await removePrematurePendingPredictions(allAsc);

  const targetKey = `${targetDate}T${drawTimeFor(targetType)}`;
  const before = allAsc.filter((draw) => `${draw.draw_date}T${draw.draw_time}` < targetKey);

  const existing = await db
    .select({ id: uk49sPredictions.id, componentScores: uk49sPredictions.componentScores })
    .from(uk49sPredictions)
    .where(and(eq(uk49sPredictions.predictionDate, targetDate), eq(uk49sPredictions.drawType, targetType)))
    .limit(1);

  const extendedConfig = await getSuperHybridExtendedConfig(targetType);
    // Defensive: ensure directionWeights always has both directions
    const directionWeights = extendedConfig.directionWeights ?? {
      LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
    };
    const direction = targetType === "teatime" ? "LUNCH_TO_TEA" : "TEA_TO_LUNCH";
    const weights = directionWeights[direction];

  const prediction = buildSuperHybridPrediction({ before, targetType, targetDate, weights, extendedConfig });
  if (!prediction) {
    return {
      ...base,
      target,
      source: sourceRef,
      removedPremature,
      error: `Not enough history to build the ${targetType} flip-flop call (need at least ${20} prior draws).`,
    };
  }

  const values = {
    drawType: targetType,
    predictionDate: targetDate,
    predictedMain1: prediction.numbers[0],
    predictedMain2: prediction.numbers[1],
    predictedMain3: prediction.numbers[2],
    predictedMain4: prediction.numbers[3],
    predictedBooster: prediction.bonus_numbers[0],
    modelConfigId: null,
    trainingCutoff: source.draw_date,
    componentScores: JSON.stringify({
      strategy: SUPERHYBRID_STRATEGY,
      version: SUPERHYBRID_VERSION,
      source: sourceRef,
      weights,
      confidence: prediction.confidence,
      extendedConfig: {
        directionWeights: extendedConfig.directionWeights,
        flipFlopStrength: extendedConfig.flipFlopStrength,
        enableFlipFlop: extendedConfig.enableFlipFlop,
        optimizationScore: extendedConfig.optimizationScore,
      },
    }),
    overallScore: prediction.confidence,
    status: "pending" as const,
    updatedAt: new Date(),
    ...(userId ? { userId } : {}),
  };

  if (existing.length > 0) {
    const id = existing[0].id;
    if (isFlipFlopRow(existing[0].componentScores)) {
      // Already the correct flip-flop call for this target — leave it untouched.
      return {
        success: true,
        created: false,
        target,
        source: sourceRef,
        prediction: await getPredictionInfo(id),
        removedPremature,
      };
    }
    // A legacy (same-session) row sat on this target — correct it in place so the
    // live call is always the flip-flop prediction.
    await db.update(uk49sPredictions).set(values).where(eq(uk49sPredictions.id, id));
    await matchPredictionWithResult(id);
    return {
      success: true,
      created: true,
      target,
      source: sourceRef,
      prediction: await getPredictionInfo(id),
      removedPremature,
    };
  }

  const [stored] = await db.insert(uk49sPredictions).values(values).returning();
  await matchPredictionWithResult(stored.id);

  logger.info(
    { targetType, targetDate, sourceType: source.drawType, sourceDate: source.draw_date },
    "Generated flip-flop prediction (latest draw → opposite session)",
  );

  return {
    success: true,
    created: true,
    target,
    source: sourceRef,
    prediction: await getPredictionInfo(stored.id),
    removedPremature,
  };
}

// ---------------------------------------------------------------------------
// Ablation backtest
// ---------------------------------------------------------------------------

/**
 * Runs a component ablation backtest: evaluates the same OOS period with
 * different component subsets to measure each component's true out-of-sample
 * impact. Uses exactly the same chronological OOS rules as the main backtest.
 */
export async function runAblationBacktest(
  draws: Uk49sDraw[],
  options: { weights?: SuperHybridWeights; only?: DrawType | null; startDate?: string; endDate?: string; maxTests?: number } = {},
): Promise<AblationReport> {
  const { runComponentAblation } = await import("@workspace/db/schema");
  return runComponentAblation(draws, options);
}

// ---------------------------------------------------------------------------
// Walk-forward validation
// ---------------------------------------------------------------------------

/**
 * Walk-forward validation: TRAIN → OPTIMIZE → VALIDATE → FREEZE → OOS TEST.
 *
 * Splits the chronological data into phases:
 *   - TRAIN: first 40% of data (used for initial weight estimation)
 *   - OPTIMIZE: next 20% (weights tuned on this window)
 *   - VALIDATE: next 20% (validation of tuned weights)
 *   - FREEZE: config frozen after validation
 *   - OOS_TEST: final 20% (true out-of-sample test with frozen config)
 *
 * Every historical prediction only uses data available before its target draw.
 */
export async function runWalkForwardValidation(
  draws: Uk49sDraw[],
  options: { weights?: SuperHybridWeights; only?: DrawType | null; startDate?: string; endDate?: string; maxTests?: number; walkForwardWindow?: number; extendedConfig?: SuperHybridExtendedConfig } = {},
): Promise<WalkForwardReport> {
  const { runWalkForwardValidation: runWFV } = await import("@workspace/db/schema");
  return runWFV(draws, options);
}
