/**
 * Strategy 2 auto-tuner — suggest-only.
 *
 * After each evaluation pass the candidates (every tail-search weight variant
 * plus the ensemble that is the live call) are scored walk-forward over the
 * same search/OOS windows the admin tail-search page uses. A candidate is
 * *suggested* when it beats the live ensemble on the held-out window with
 * z >= 1.96. Nothing changes the live config here: a suggestion applies only
 * when the owner approves it via the admin endpoint, and that approval is
 * recorded on the evaluation row.
 *
 * Honest baseline: a fixed 4+1 line hits any of the 7 drawn balls with
 * p = 7/49 = 1/7 per pick, so the chance-level mean is 5/7 ≈ 0.7143 total
 * hits per line. The z-score is (observed − mean) / SE with SE from 5 picks.
 */

import { db } from "@workspace/db";
import {
  uk49sTuningRuns,
  ensembleAverageWeights,
  SUPERHYBRID_WEIGHT_ORDER,
  type SuperHybridWeights,
  type TailSearchMetrics,
} from "@workspace/db/schema";
import { desc, eq } from "drizzle-orm";
import {
  datasetState,
  generateFlipFlopPrediction,
  getSuperHybridConfig,
  getTailWeightSearch,
  updateSuperHybridWeights,
  type SuperHybridConfig,
} from "./superhybrid-service";
import { logger } from "./logger";

/** Chance-level mean total hits per line: 5 picks × (7 balls / 49 numbers). */
const CHANCE_MEAN_HITS = (5 * 7) / 49;
const CHANCE_P = 7 / 49;
const PROMOTE_Z_THRESHOLD = 1.96;
/** Don't re-evaluate more often than this while no new draw has landed. */
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

export interface TuningCandidateResult {
  id: string;
  label: string;
  weights: SuperHybridWeights;
  selection: "weighted" | "diversified";
  oos: TailSearchMetrics;
  /** Standardised difference from the chance-level mean on the OOS window. */
  zVsChance: number;
  /** Standardised difference from the live ensemble on the same OOS draws. */
  zVsLive: number | null;
}

export interface TuningRecommendation {
  action: "keep" | "promote";
  candidateId: string | null;
  label: string | null;
  z: number | null;
  reason: string;
}

export interface TuningRun {
  id: number;
  createdAt: string;
  liveMode: SuperHybridConfig["mode"];
  liveLabel: string;
  liveWeights: SuperHybridWeights;
  windows: {
    search: { startDate: string | null; endDate: string | null; testedDraws: number };
    oos: { startDate: string | null; endDate: string | null; testedDraws: number };
  };
  candidates: TuningCandidateResult[];
  recommendation: TuningRecommendation;
  applied: { candidateId: string; label: string; at: string } | null;
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** SE of the mean total hits per line over n draws (5 picks, p = 1/7 each). */
function seOfMean(n: number): number {
  return Math.sqrt((5 * CHANCE_P * (1 - CHANCE_P)) / Math.max(1, n));
}

function zScore(avg: number, n: number): number {
  return (avg - CHANCE_MEAN_HITS) / seOfMean(n);
}

function buildRecommendation(
  candidates: TuningCandidateResult[],
  liveId: string,
): TuningRecommendation {
  const challengers = candidates.filter((c) => c.id !== liveId);
  const best = [...challengers].sort((a, b) => (b.zVsLive ?? -Infinity) - (a.zVsLive ?? -Infinity))[0];

  if (!best || best.zVsLive === null || best.zVsLive < PROMOTE_Z_THRESHOLD) {
    const top = challengers
      .map((c) => ({ id: c.id, label: c.label, z: c.zVsLive ?? -Infinity }))
      .sort((a, b) => b.z - a.z)[0];
    return {
      action: "keep",
      candidateId: null,
      label: null,
      z: top ? round(top.z) : null,
      reason:
        top && top.z > -Infinity
          ? `No variant beats the live ensemble with statistical significance on the held-out window (best: ${top.label}, z = ${round(top.z).toFixed(2)} vs live). Keep the current ensemble.`
          : "No challenger could be scored on the held-out window. Keep the current ensemble.",
    };
  }

  return {
    action: "promote",
    candidateId: best.id,
    label: best.label,
    z: round(best.zVsLive),
    reason: `${best.label} beats the live ensemble on the held-out window with z = ${best.zVsLive.toFixed(2)} (p < 0.05). Approving applies it as the live call.`,
  };
}

/**
 * Runs the Strategy 2 evaluation: the cached tail search (same engine, same
 * windows) plus per-candidate z-scores against chance and against the live
 * ensemble. Persists the run and returns it. Never writes the live config.
 */
export async function runTuningEvaluation(): Promise<TuningRun> {
  const report = await getTailWeightSearch();
  const config = await getSuperHybridConfig("lunchtime");
  const live = report.candidates.find((c) => c.id === "ensemble");
  const liveOos = live?.oos ?? null;

  const candidates: TuningCandidateResult[] = report.candidates.map((c) => {
    const n = c.oos.testedDraws;
    let zVsLive: number | null = null;
    if (c.id !== "ensemble" && liveOos && n > 0 && liveOos.testedDraws > 0) {
      const seDiff = Math.sqrt(
        seOfMean(n) ** 2 + seOfMean(liveOos.testedDraws) ** 2,
      );
      zVsLive = seDiff > 0 ? (c.oos.avgHits - liveOos.avgHits) / seDiff : null;
    }
    return {
      id: c.id,
      label: c.label,
      weights: c.weights,
      selection: c.selection,
      oos: c.oos,
      zVsChance: n > 0 ? round(zScore(c.oos.avgHits, n)) : 0,
      zVsLive: zVsLive === null ? null : round(zVsLive),
    };
  });

  const recommendation = buildRecommendation(candidates, "ensemble");
  const liveWeights = config.mode === "ensemble" ? ensembleAverageWeights() : config.weights;

  const [stored] = await db
    .insert(uk49sTuningRuns)
    .values({
      liveMode: config.mode,
      liveWeights: liveWeights as unknown as Record<string, unknown>,
      searchStart: report.windows.search.startDate ?? undefined,
      searchEnd: report.windows.search.endDate ?? undefined,
      searchTested: report.windows.search.testedDraws,
      oosStart: report.windows.oos.startDate ?? undefined,
      oosEnd: report.windows.oos.endDate ?? undefined,
      oosTested: report.windows.oos.testedDraws,
      candidates: candidates as unknown as Record<string, unknown>,
      recommendation: recommendation as unknown as Record<string, unknown>,
    })
    .returning();

  logger.info(
    { runId: stored.id, action: recommendation.action, z: recommendation.z },
    "Strategy 2 tuning evaluation stored",
  );

  return {
    id: stored.id,
    createdAt: stored.createdAt.toISOString(),
    liveMode: config.mode,
    liveLabel: config.mode === "ensemble" ? "Ensemble (Strategy 2)" : "Variant weights",
    liveWeights,
    windows: report.windows,
    candidates,
    recommendation,
    applied: null,
  };
}

/** Runs the evaluation only when the latest one is stale (no new draw, < 24 h → skip). */
export async function runTuningEvaluationIfStale(): Promise<TuningRun | null> {
  try {
    const [state, latest] = await Promise.all([datasetState(), getLatestTuningRun()]);
    const fresh =
      latest &&
      latest.createdAt &&
      Date.now() - new Date(latest.createdAt).getTime() < STALE_AFTER_MS &&
      latest.windows.oos.endDate !== null &&
      state.latestDate !== null &&
      latest.windows.oos.endDate >= state.latestDate;
    if (fresh) return null;
    return await runTuningEvaluation();
  } catch (error) {
    logger.error({ error }, "Strategy 2 tuning evaluation failed");
    return null;
  }
}

function rowToRun(row: typeof uk49sTuningRuns.$inferSelect): TuningRun {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    liveMode: row.liveMode as SuperHybridConfig["mode"],
    liveLabel: row.liveMode === "ensemble" ? "Ensemble (Strategy 2)" : "Variant weights",
    liveWeights: (row.liveWeights ?? {}) as SuperHybridWeights,
    windows: {
      search: { startDate: row.searchStart, endDate: row.searchEnd, testedDraws: row.searchTested },
      oos: { startDate: row.oosStart, endDate: row.oosEnd, testedDraws: row.oosTested },
    },
    candidates: (row.candidates ?? []) as TuningCandidateResult[],
    recommendation: (row.recommendation ?? {}) as TuningRecommendation,
    applied: row.appliedCandidate
      ? { candidateId: row.appliedCandidate, label: row.appliedLabel ?? row.appliedCandidate, at: (row.appliedAt ?? new Date()).toISOString() }
      : null,
  };
}

/** Latest stored evaluation, or null when none has run yet. */
export async function getLatestTuningRun(): Promise<TuningRun | null> {
  const [row] = await db.select().from(uk49sTuningRuns).orderBy(desc(uk49sTuningRuns.id)).limit(1);
  return row ? rowToRun(row) : null;
}

/**
 * Applies an evaluated candidate as the live call. Only the owner's explicit
 * approval calls this; the change and its provenance are recorded on the run.
 * "ensemble" re-arms the Strategy 2 ensemble; any other id applies that
 * variant's exact evaluated weights.
 */
export async function applyApprovedTuning(candidateId: string): Promise<{
  config: { lunchtime: SuperHybridConfig; teatime: SuperHybridConfig };
  run: TuningRun | null;
}> {
  const run = await getLatestTuningRun();
  if (!run) throw new Error("No tuning evaluation exists yet — run one first.");

  const candidate = run.candidates.find((c) => c.id === candidateId);
  if (!candidate) throw new Error(`Unknown candidate: ${candidateId}`);

  const mode: SuperHybridConfig["mode"] = candidateId === "ensemble" ? "ensemble" : "variant";
  const weights = mode === "ensemble" ? ensembleAverageWeights() : candidate.weights;

  const config = await updateSuperHybridWeights(weights, mode);
  // Regenerate the pending flip-flop row so the live call reflects the change
  // immediately rather than waiting for the next draw.
  await generateFlipFlopPrediction().catch((error: unknown) => {
    logger.warn({ error }, "Flip-flop regeneration after tuning approval failed");
  });

  await db
    .update(uk49sTuningRuns)
    .set({
      appliedCandidate: candidateId,
      appliedLabel: candidate.label,
      appliedAt: new Date(),
    })
    .where(eq(uk49sTuningRuns.id, run.id));

  logger.info(
    { runId: run.id, candidateId, mode, weights: SUPERHYBRID_WEIGHT_ORDER.map((k) => `${k}:${weights[k]}`) },
    "Tuning suggestion approved — live call updated",
  );

  return { config, run: await getLatestTuningRun() };
}
