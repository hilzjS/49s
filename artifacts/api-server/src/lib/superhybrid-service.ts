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
  ENSEMBLE_LABEL,
  SUPERHYBRID_STRATEGY,
  SUPERHYBRID_VERSION,
  SUPERHYBRID_WEIGHT_ORDER,
  TAIL_SEARCH_CANDIDATES,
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
  runTailWeightSearch,
  buildSuperHybridPrediction,
  buildSuperHybridCoveragePrediction,
  deriveTwoPlusBonusLine,
  ensembleAverageWeights,
  addDaysIso,
  MIN_TRAIN,
  type Direction,
  type DrawType,
  type SessionDraw,
  type SuperHybridPrediction,
  type SuperHybridWeights,
  type SuperHybridExtendedConfig,
  type DEFAULT_EXTENDED_CONFIG,
  type SuperHybridRun,
  type TwoPlusBonusLine,
  type AblationConfig,
  type AblationReport,
  type SessionMetrics,
  type TailSearchReport,
  type Uk49sDraw,
  type WalkForwardReport,
} from "@workspace/db/schema";
import { and, eq, gte, sql } from "drizzle-orm";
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
  /**
   * Scoring mode of the live call. "ensemble" (Strategy 2) scores with the
   * mean of every variant's weights; "variant" uses the configured weights.
   */
  mode: "ensemble" | "variant";
}

/** The weights the live call actually scores with, given the config mode. */
export function weightsForMode(config: Pick<SuperHybridConfig, "mode" | "weights">): SuperHybridWeights {
  return config.mode === "ensemble" ? ensembleAverageWeights() : config.weights;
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
  /** Per-number component support for the selected numbers. */
  support?: SuperHybridPrediction["support"];
  /** Derived 2+Bonus line: top 2 scored mains + the same booster. */
  twoPlusBonus?: TwoPlusBonusLine | null;
  version: string;
  modelConfigId: number | null;
  /** Ready-made admin caption, e.g. "Predicting TEA — Source: LUNCH 2026-10-01". */
  sourceLabel: string;
  /** The complete flip-flop step, for transparency on the client. */
  cycle: { sourceSession: DrawType; sourceDate: string; targetSession: DrawType; targetDate: string };
  /** `${targetDate}|${targetSession}` — the natural dedupe key for this step. */
  cycleKey: string;
  /** Scoring mode of the live call: "ensemble" (Strategy 2) or "variant". */
  mode?: SuperHybridConfig["mode"];
}

const SESSION_LABEL: Record<DrawType, string> = { lunchtime: "LUNCH", teatime: "TEA" };

/**
 * Marks prediction rows produced by `buildSuperHybridPrediction` — the same
 * function the walk-forward backtest scores. Pending flip-flop rows without
 * this marker were written by the retired simple algorithm and are corrected
 * in place on the next cycle.
 */
const SUPERHYBRID_ENGINE = "superhybrid-engine-v1";

// ---------------------------------------------------------------------------
// Free plan prediction limit enforcement
// ---------------------------------------------------------------------------

/** Maximum predictions a Free user may generate per rolling 7-day window. */
const FREE_PLAN_MAX_PREDICTIONS_PER_WEEK = 2;

/**
 * Returns the user's current plan from the subscriptions table.
 * Unknown users are treated as Free by default.
 * Admins (role `admin` in profiles, or listed in ADMIN_USER_IDS) are premium.
 */
async function getUserPlan(userId: string): Promise<"free" | "pro" | "vip"> {
  // Check if user is an admin via environment variable
  const adminUserIds = process.env.ADMIN_USER_IDS?.split(',').map(id => id.trim()) || [];
  if (adminUserIds.includes(userId)) {
    return "vip";
  }

  // Admins are always premium, regardless of the stored plan.
  try {
    const adminRow = await db.execute(sql`select role from profiles where id::text = ${userId} limit 1`);
    if ((adminRow.rows as { role?: string }[])[0]?.role === "admin") return "vip";
  } catch {
    // profiles unavailable → fall back to the stored subscription below.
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

/** Scoring mode stored in the description JSON ("ensemble" = Strategy 2). */
function parseMode(description: string | null): SuperHybridConfig["mode"] {
  if (!description) return "variant";
  try {
    const parsed = JSON.parse(description) as { mode?: string };
    return parsed.mode === "ensemble" ? "ensemble" : "variant";
  } catch {
    return "variant";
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
    mode: parseMode(row?.description ?? null),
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
 * Replaces the live engine weights for both sessions (admin-initiated only).
 * `mode` selects the scoring mode: "variant" (the given weights) or "ensemble"
 * (Strategy 2 — the mean of every variant's weights; `weights` is recorded for
 * display). Clears the cached walk-forward report and re-warms it.
 */
export async function updateSuperHybridWeights(
  weights: SuperHybridWeights,
  mode: SuperHybridConfig["mode"] = "variant",
): Promise<{ lunchtime: SuperHybridConfig; teatime: SuperHybridConfig }> {
  for (const drawType of ["lunchtime", "teatime"] as DrawType[]) {
    await getSuperHybridConfig(drawType);
    const row = await readRow(drawType);
    if (!row) continue;
    let description: Record<string, unknown> = {};
    if (row.description) {
      try {
        const parsed = JSON.parse(row.description);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          description = parsed as Record<string, unknown>;
        }
      } catch {
        // start from a fresh description
      }
    }
    description.weights = weights;
    description.mode = mode;
    if (description.directionWeights) {
      description.directionWeights = { LUNCH_TO_TEA: weights, TEA_TO_LUNCH: weights };
    }
    await db
      .update(uk49sModelConfigs)
      .set({ ...weightsToColumns(weights), description: JSON.stringify(description), updatedAt: new Date() })
      .where(eq(uk49sModelConfigs.id, row.id));
  }
  performanceCache = null;
  coverageCache = null;
  warmSuperHybridPerformance();
  const [lunchtime, teatime] = await Promise.all([
    getSuperHybridConfig("lunchtime"),
    getSuperHybridConfig("teatime"),
  ]);
  return { lunchtime, teatime };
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

  // Same engine and weights as the walk-forward backtest (single code path).
  const config = await getSuperHybridConfig(targetType);
  const liveLabel = liveWeightsLabel(weightsForMode(config));
  const prediction = buildSuperHybridPrediction({
    before,
    targetType,
    targetDate,
    weights: weightsForMode(config),
  });

  if (!prediction || prediction.numbers.length < 4 || prediction.bonus_numbers.length === 0) {
    const hasSourceHistory = before.some((draw) => draw.drawType === oppositeSession(targetType));
    return {
      ok: false,
      error: hasSourceHistory
        ? `Not enough history to build a ${SESSION_LABEL[targetType]} prediction (need at least ${MIN_TRAIN} prior draws).`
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
      support: prediction.support,
      twoPlusBonus: deriveTwoPlusBonusLine(
        prediction.numbers,
        prediction.support,
        prediction.bonus_numbers[0],
      ),
      version: config.version,
      modelConfigId: config.id,
      mode: config.mode,
      sourceLabel:
        `Predicting ${SESSION_LABEL[targetType]} — Source: ${SESSION_LABEL[source.drawType]} ${source.draw_date}` +
        (liveLabel ? ` · ${liveLabel}` : ""),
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
// Coverage mode: N disjoint lines for the same target
// ---------------------------------------------------------------------------

/** 12 disjoint lines use 48 of the 49 numbers; a 13th is impossible. */
export const COVERAGE_MAX_LINES = 12;
let coverageCache: { key: string; coverage: SuperHybridCoverage } | null = null;

export interface SuperHybridCoverageLine {
  numbers: number[];
  bonus_numbers: number[];
  confidence: number;
}

export interface SuperHybridCoverage {
  drawType: DrawType;
  targetDate: string;
  source: SuperHybridPrediction["source"];
  weights: SuperHybridWeights;
  version: string;
  modelConfigId: number | null;
  sourceLabel: string;
  cycleKey: string;
  lines: SuperHybridCoverageLine[];
}

/**
 * The live flip-flop target as N spread-out lines. Each line has the same
 * per-line odds as the single call; lines are disjoint so more lines is the
 * only honest way to raise the chance of at least one good hit.
 */
export async function getSuperHybridCoverage(
  requestedLines: number,
): Promise<{ ok: true; coverage: SuperHybridCoverage } | { ok: false; error: string }> {
  const parsed = Number.isFinite(requestedLines) ? Math.floor(requestedLines) : 1;
  const lines = Math.max(1, Math.min(COVERAGE_MAX_LINES, parsed || 1));

  // Lines are prefix-consistent (line k only depends on lines before it), so
  // cache the full 12-line set per dataset state and slice to the request.
  const state = await datasetState();
  let full = coverageCache && coverageCache.key === state.key ? coverageCache.coverage : null;

  if (!full) {
    const draws = await db.select().from(uk49sDraws);
    if (draws.length === 0) return { ok: false, error: "No draws are recorded yet." };
    const allAsc = sortChronological(toSessionDraws(draws));
    const source = latestCompletedDraw(allAsc);
    if (!source) return { ok: false, error: "No draws are recorded yet." };

    const { targetType, targetDate } = flipFlopTargetOf(source);
    const targetKey = `${targetDate}T${drawTimeFor(targetType)}`;
    const before = allAsc.filter((draw) => `${draw.draw_date}T${draw.draw_time}` < targetKey);

    const config = await getSuperHybridConfig(targetType);
    const liveLabel = liveWeightsLabel(weightsForMode(config));
    const predictions = buildSuperHybridCoveragePrediction({
      before,
      targetType,
      targetDate,
      weights: weightsForMode(config),
      lines: COVERAGE_MAX_LINES,
    });
    if (predictions.length === 0) {
      return {
        ok: false,
        error: `Not enough history to build a ${SESSION_LABEL[targetType]} coverage set (need at least ${MIN_TRAIN} prior draws).`,
      };
    }

    full = {
      drawType: targetType,
      targetDate,
      source: predictions[0].source,
      weights: config.weights,
      version: config.version,
      modelConfigId: config.id,
      sourceLabel:
        `Predicting ${SESSION_LABEL[targetType]} — Source: ${SESSION_LABEL[source.drawType]} ${source.draw_date}` +
        (liveLabel ? ` · ${liveLabel}` : ""),
      cycleKey: `${targetDate}|${targetType}`,
      lines: predictions.map((p) => ({
        numbers: p.numbers,
        bonus_numbers: p.bonus_numbers,
        confidence: p.confidence,
      })),
    };
    coverageCache = { key: state.key, coverage: full };
  }

  return {
    ok: true,
    coverage: { ...full, lines: full.lines.slice(0, lines) },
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

/** Whether a stored flip-flop row was produced by the real engine. */
function isEngineRow(componentScores: string | null): boolean {
  if (!componentScores) return false;
  try {
    return (JSON.parse(componentScores) as { engine?: string }).engine === SUPERHYBRID_ENGINE;
  } catch {
    return false;
  }
}

/** Weights recorded on a stored engine row, if any. */
function storedWeights(componentScores: string | null): Partial<SuperHybridWeights> | null {
  if (!componentScores) return null;
  try {
    return (JSON.parse(componentScores) as { weights?: Partial<SuperHybridWeights> }).weights ?? null;
  } catch {
    return null;
  }
}

/** Scoring mode recorded on a stored engine row ("ensemble" = Strategy 2). */
function storedMode(componentScores: string | null): SuperHybridConfig["mode"] | null {
  if (!componentScores) return null;
  try {
    const parsed = JSON.parse(componentScores) as { mode?: string };
    return parsed.mode === "ensemble" ? "ensemble" : "variant";
  } catch {
    return null;
  }
}

function sameWeights(a: Partial<SuperHybridWeights> | null, b: SuperHybridWeights): boolean {
  if (!a) return false;
  return SUPERHYBRID_WEIGHT_ORDER.every(
    (key) => typeof a[key] === "number" && Math.abs((a[key] as number) - b[key]) < 1e-9,
  );
}

/** The tail-search candidate label matching these live weights, if any. */
export function liveWeightsLabel(weights: SuperHybridWeights): string | null {
  const match = TAIL_SEARCH_CANDIDATES.find(
    (candidate) => candidate.selection === "weighted" && sameWeights(candidate.weights, weights),
  );
  if (match) return match.label;
  if (sameWeights(ensembleAverageWeights(TAIL_SEARCH_CANDIDATES), weights)) return ENSEMBLE_LABEL;
  return null;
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
    const rawDrawType = p.drawType.trim();
    if (rawDrawType !== "lunchtime" && rawDrawType !== "teatime") return false;
    const { sourceType, sourceDate } = flipFlopSourceOf(rawDrawType, p.predictionDate.trim());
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
    .select({
      id: uk49sPredictions.id,
      componentScores: uk49sPredictions.componentScores,
      status: uk49sPredictions.status,
      predictedMain1: uk49sPredictions.predictedMain1,
      predictedMain2: uk49sPredictions.predictedMain2,
      predictedMain3: uk49sPredictions.predictedMain3,
      predictedMain4: uk49sPredictions.predictedMain4,
      predictedBooster: uk49sPredictions.predictedBooster,
    })
    .from(uk49sPredictions)
    .where(and(eq(uk49sPredictions.predictionDate, targetDate), eq(uk49sPredictions.drawType, targetType)))
    .limit(1);

  // Build the call with the same pure function the walk-forward backtest
  // scores, using the live config's scoring mode (ensemble = Strategy 2).
  const config = await getSuperHybridConfig(targetType);
  const liveWeights = weightsForMode(config);
  const prediction = buildSuperHybridPrediction({
    before,
    targetType,
    targetDate,
    weights: liveWeights,
  });
  const best4 = prediction?.numbers ?? [];
  const booster = prediction?.bonus_numbers[0];

  if (!prediction || best4.length < 4 || booster === undefined) {
    return {
      ...base,
      target,
      source: sourceRef,
      removedPremature,
      error: `Not enough history to build the ${targetType} flip-flop call (need at least ${MIN_TRAIN} prior draws).`,
    };
  }

  const values = {
    drawType: targetType,
    predictionDate: targetDate,
    predictedMain1: best4[0],
    predictedMain2: best4[1],
    predictedMain3: best4[2],
    predictedMain4: best4[3],
    predictedBooster: booster,
    modelConfigId: config.id,
    trainingCutoff: source.draw_date,
    componentScores: JSON.stringify({
      strategy: SUPERHYBRID_STRATEGY,
      engine: SUPERHYBRID_ENGINE,
      version: config.version,
      mode: config.mode,
      source: sourceRef,
      weights: liveWeights,
      contributions: prediction.contributions,
      confidence: prediction.confidence,
      support: prediction.support,
    }),
    overallScore: prediction.confidence,
    status: "pending" as const,
    updatedAt: new Date(),
    ...(userId ? { userId } : {}),
  };

  if (existing.length > 0) {
    const row = existing[0];
    if (isFlipFlopRow(row.componentScores)) {
      const stalePendingEngine =
        row.status === "pending" &&
        isEngineRow(row.componentScores) &&
        (storedMode(row.componentScores) !== config.mode ||
          !sameWeights(storedWeights(row.componentScores), liveWeights) ||
          row.predictedMain1 !== values.predictedMain1 ||
          row.predictedMain2 !== values.predictedMain2 ||
          row.predictedMain3 !== values.predictedMain3 ||
          row.predictedMain4 !== values.predictedMain4 ||
          row.predictedBooster !== values.predictedBooster);
      // Up-to-date engine calls and historical (matched) rows are never rewritten.
      if (!stalePendingEngine && (isEngineRow(row.componentScores) || row.status !== "pending")) {
        return {
          success: true,
          created: false,
          target,
          source: sourceRef,
          prediction: await getPredictionInfo(row.id),
          removedPremature,
        };
      }
      // A pending row from the retired simple algorithm, or an engine row built
      // with previous weights, is corrected in place below.
    }
    // A legacy (same-session) row sat on this target — correct it in place so the
    // live call is always the flip-flop prediction.
    await db.update(uk49sPredictions).set(values).where(eq(uk49sPredictions.id, row.id));
    await matchPredictionWithResult(row.id);
    return {
      success: true,
      created: true,
      target,
      source: sourceRef,
      prediction: await getPredictionInfo(row.id),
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

// ---------------------------------------------------------------------------
// Public walk-forward performance (same engine and weights as the live call)
// ---------------------------------------------------------------------------

export interface SuperHybridPerformanceReport {
  strategy: string;
  version: string;
  modelConfigId: number | null;
  weights: SuperHybridWeights;
  generatedAt: string;
  window: {
    startDate: string | null;
    endDate: string | null;
    testedDraws: number;
  };
  overall: SessionMetrics;
  bySession: { lunchtime: SessionMetrics; teatime: SessionMetrics };
}

let performanceCache: { key: string; promise: Promise<SuperHybridPerformanceReport> } | null = null;

/** Trailing evaluation window for the public performance report. */
const PERFORMANCE_WINDOW_DAYS = 365;

/** Cheap fingerprint of the draw table: changes whenever any draw is added or edited. */
export async function datasetState(): Promise<{ key: string; latestDate: string | null }> {
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      latestDate: sql<string | null>`max(${uk49sDraws.drawDate})`,
      latestChange: sql<string | null>`max(${uk49sDraws.updatedAt})::text`,
    })
    .from(uk49sDraws);
  return {
    key: `${row?.total ?? 0}|${row?.latestDate ?? ""}|${row?.latestChange ?? ""}`,
    latestDate: row?.latestDate ?? null,
  };
}

/**
 * Walk-forward performance of the live engine, cached per dataset state. Uses
 * `runSuperHybridBacktestAsync` with the SuperHybrid config's weights — the
 * same engine and weights as the live flip-flop call — so reported metrics and
 * live predictions come from one code path. Scores the trailing 365 days (each
 * target still trains on the full history before it) and recomputes when a new
 * draw lands.
 */
export async function getSuperHybridPerformance(): Promise<SuperHybridPerformanceReport> {
  const state = await datasetState();
  if (performanceCache && performanceCache.key === state.key) return performanceCache.promise;

  const startDate = state.latestDate ? addDaysIso(state.latestDate, -PERFORMANCE_WINDOW_DAYS) : undefined;
  const promise = (async (): Promise<SuperHybridPerformanceReport> => {
    const [draws, config] = await Promise.all([
      db.select().from(uk49sDraws),
      getSuperHybridConfig("lunchtime"),
    ]);
    const report = await runSuperHybridBacktestAsync(draws, {
      weights: weightsForMode(config),
      startDate,
    });
    return {
      strategy: report.strategy,
      version: report.version,
      modelConfigId: config.id,
      weights: report.weights,
      generatedAt: new Date().toISOString(),
      window: {
        startDate: report.runs.length ? report.runs[0].target_date : null,
        endDate: report.runs.length ? report.runs[report.runs.length - 1].target_date : null,
        testedDraws: report.testedDraws,
      },
      overall: report.overall,
      bySession: report.bySession,
    };
  })();

  performanceCache = { key: state.key, promise };
  promise.catch(() => {
    if (performanceCache?.key === state.key) performanceCache = null;
  });
  return promise;
}

/** Starts the (slow) walk-forward report in the background; no-op when cached. */
export function warmSuperHybridPerformance(): void {
  void getSuperHybridPerformance().catch((error: unknown) => {
    logger.error({ error }, "SuperHybrid performance warm-up failed");
  });
}

// ---------------------------------------------------------------------------
// 4-hit tail weight search (admin, diagnostic only)
// ---------------------------------------------------------------------------

let tailSearchCache: { key: string; promise: Promise<TailSearchReport> } | null = null;

/**
 * Runs the 4-hit tail weight search over the full draw history and caches the
 * report per dataset state. Diagnostic only: no config or prediction is written.
 * Marks the candidate whose weights and selection match the live config as the
 * live call (isDefault), so the report always points at the real live model.
 */
export async function getTailWeightSearch(): Promise<TailSearchReport> {
  const state = await datasetState();
  if (tailSearchCache && tailSearchCache.key === state.key) return tailSearchCache.promise;

  const promise = (async () => {
    const [draws, config] = await Promise.all([
      db.select().from(uk49sDraws),
      getSuperHybridConfig("lunchtime"),
    ]);
    const report = await runTailWeightSearch(draws);
    const liveWeights = weightsForMode(config);
    for (const candidate of report.candidates) {
      candidate.isDefault =
        candidate.selection === "weighted" && sameWeights(candidate.weights, liveWeights);
    }
    return report;
  })();

  tailSearchCache = { key: state.key, promise };
  promise.catch(() => {
    if (tailSearchCache?.key === state.key) tailSearchCache = null;
  });
  return promise;
}