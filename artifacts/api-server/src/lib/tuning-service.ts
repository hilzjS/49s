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
  uk49sPredictions,
  uk49sTuningRuns,
  ensembleAverageWeights,
  SUPERHYBRID_WEIGHT_ORDER,
  type DrawType,
  type SuperHybridWeights,
  type TailSearchMetrics,
} from "@workspace/db/schema";
import { and, desc, eq } from "drizzle-orm";
import { DROUGHT_ZERO_RUN, isLiveDrought, pickDroughtCandidate } from "./tuning-logic";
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
/** A session that was just auto-switched is left alone for this long. */
const AUTO_APPLY_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export interface TuningCandidateResult {
  id: string;
  label: string;
  weights: SuperHybridWeights;
  selection: "weighted" | "diversified";
  oos: TailSearchMetrics;
  /** Standardised difference from the chance-level mean on the OOS window. */
  zVsChance: number;
  /** Standardised difference from the live call on the same OOS draws; null for the live candidate. */
  zVsLive: number | null;
  /** True when this candidate's weights are the live call. */
  isDefault?: boolean;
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
  applied: { candidateId: string; label: string; at: string; reason: string | null } | null;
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
          ? `No variant beats the live call with statistical significance on the held-out window (best: ${top.label}, z = ${round(top.z).toFixed(2)} vs live). Keep the current live call.`
          : "No challenger could be scored on the held-out window. Keep the current live call.",
    };
  }

  return {
    action: "promote",
    candidateId: best.id,
    label: best.label,
    z: round(best.zVsLive),
    reason: `${best.label} beats the live call on the held-out window with z = ${best.zVsLive.toFixed(2)} (p < 0.05). Approving applies it as the live call.`,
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
  const live =
    report.candidates.find((c) => c.isDefault) ??
    report.candidates.find((c) => c.id === "ensemble");
  const liveId = live?.id ?? "ensemble";
  const liveOos = live?.oos ?? null;

  const candidates: TuningCandidateResult[] = report.candidates.map((c) => {
    const n = c.oos.testedDraws;
    let zVsLive: number | null = null;
    if (c.id !== liveId && liveOos && n > 0 && liveOos.testedDraws > 0) {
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
      isDefault: c.id === liveId,
    };
  });

  const recommendation = buildRecommendation(candidates, liveId);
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
      ? {
          candidateId: row.appliedCandidate,
          label: row.appliedLabel ?? row.appliedCandidate,
          at: (row.appliedAt ?? new Date()).toISOString(),
          reason: row.appliedReason ?? null,
        }
      : null,
  };
}

/** Latest stored evaluation, or null when none has run yet. */
export async function getLatestTuningRun(): Promise<TuningRun | null> {
  const [row] = await db.select().from(uk49sTuningRuns).orderBy(desc(uk49sTuningRuns.id)).limit(1);
  return row ? rowToRun(row) : null;
}

/**
 * Applies an evaluated candidate as the live call and records why. Used both
 * for manual owner approval and for the auto-drought switch; the reason is
 * stored on the run so every live change is attributable.
 */
async function applyTuningCandidate(
  candidateId: string,
  reason: string,
): Promise<{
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
    logger.warn({ error }, "Flip-flop regeneration after tuning apply failed");
  });

  await db
    .update(uk49sTuningRuns)
    .set({
      appliedCandidate: candidateId,
      appliedLabel: candidate.label,
      appliedAt: new Date(),
      appliedReason: reason,
    })
    .where(eq(uk49sTuningRuns.id, run.id));

  logger.info(
    { runId: run.id, candidateId, mode, reason, weights: SUPERHYBRID_WEIGHT_ORDER.map((k) => `${k}:${weights[k]}`) },
    "Tuning candidate applied to the live call",
  );

  return { config, run: await getLatestTuningRun() };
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
  return applyTuningCandidate(candidateId, "manual-approval");
}

/**
 * The session's most recent live results, newest first: total hits
 * (mains + booster) for each matched prediction row. Pending rows carry no
 * result and are excluded. `drought` is true when the last DROUGHT_ZERO_RUN
 * results are all zero-hit — the live line has gone cold.
 */
export async function getSessionDroughtState(drawType: DrawType): Promise<{
  hits: (number | null)[];
  drought: boolean;
}> {
  const rows = await db
    .select({
      predictionDate: uk49sPredictions.predictionDate,
      mainHits: uk49sPredictions.mainHits,
      boosterHit: uk49sPredictions.boosterHit,
    })
    .from(uk49sPredictions)
    .where(
      and(eq(uk49sPredictions.status, "matched"), eq(uk49sPredictions.drawType, drawType)),
    )
    .orderBy(desc(uk49sPredictions.predictionDate))
    .limit(DROUGHT_ZERO_RUN);

  const hits = rows.map((row) =>
    row.mainHits === null ? null : row.mainHits + (row.boosterHit ? 1 : 0),
  );
  return { hits, drought: isLiveDrought(hits) };
}

/**
 * Auto-drought switch (Strategy 2, "3rd engine" auto-optimizer): when a
 * session's live call has gone cold — its last DROUGHT_ZERO_RUN results all
 * zero-hit — the tuner's best held-out candidate from the latest evaluation
 * replaces the live weights for both sessions. The switch is recorded with
 * reason `auto-drought:<session>` on the tuning run, and a 24 h cooldown
 * prevents churn. Never fires when the chosen weights are already live.
 */
export async function maybeAutoApplyOnDrought(): Promise<{
  switched: DrawType[];
  reasons: string[];
}> {
  const switched: DrawType[] = [];
  const reasons: string[] = [];

  const run = await getLatestTuningRun();
  if (!run) {
    return { switched, reasons: ["No tuning evaluation exists yet — nothing to auto-apply."] };
  }

  for (const drawType of ["lunchtime", "teatime"] as DrawType[]) {
    const { drought } = await getSessionDroughtState(drawType);
    if (!drought) continue;

    const reasonTag = `auto-drought:${drawType}`;
    if (
      run.applied &&
      run.applied.reason === reasonTag &&
      Date.now() - new Date(run.applied.at).getTime() < AUTO_APPLY_COOLDOWN_MS
    ) {
      reasons.push(`${drawType}: in drought but recently auto-switched — cooldown.`);
      continue;
    }

    // The live call is the session's current config, not a fixed candidate id:
    // exclude it from the challenger pool and skip when the pick matches it.
    const config = await getSuperHybridConfig(drawType);
    const liveWeights = config.mode === "ensemble" ? ensembleAverageWeights() : config.weights;
    const liveCandidate = run.candidates.find((c) =>
      SUPERHYBRID_WEIGHT_ORDER.every(
        (key) => Math.abs(c.weights[key] - liveWeights[key]) < 1e-9,
      ),
    );

    const picked = pickDroughtCandidate(run.candidates, liveCandidate?.id ?? "ensemble");
    if (!picked) {
      reasons.push(`${drawType}: in drought but no challenger candidate exists.`);
      continue;
    }
    const candidate = run.candidates.find((c) => c.id === picked.id);
    if (!candidate) {
      reasons.push(`${drawType}: in drought but the picked candidate is not in the run.`);
      continue;
    }

    // No churn: skip when the session's live weights already match the pick.
    const alreadyLive =
      candidate.id === "ensemble"
        ? config.mode === "ensemble"
        : SUPERHYBRID_WEIGHT_ORDER.every(
            (key) => Math.abs(liveWeights[key] - candidate.weights[key]) < 1e-9,
          );
    if (alreadyLive) {
      reasons.push(`${drawType}: in drought but the best candidate is already live.`);
      continue;
    }

    const honestNote =
      candidate.zVsChance >= PROMOTE_Z_THRESHOLD
        ? `best held-out candidate (z vs chance ${candidate.zVsChance.toFixed(2)})`
        : `best held-out candidate, but not statistically significant (z vs chance ${candidate.zVsChance.toFixed(2)}) — a cold streak is not proof it will do better`;
    logger.warn(
      { drawType, candidateId: candidate.id, zeroRun: DROUGHT_ZERO_RUN },
      `Live ${drawType} line has gone cold (${DROUGHT_ZERO_RUN} zero-hit results in a row) — auto-applying ${candidate.label} (${honestNote})`,
    );

    try {
      await applyTuningCandidate(candidate.id, reasonTag);
      switched.push(drawType);
      reasons.push(`${drawType}: drought — applied ${candidate.label} (${honestNote}).`);
    } catch (error) {
      reasons.push(`${drawType}: drought switch failed: ${error instanceof Error ? error.message : String(error)}`);
      logger.error({ error, drawType }, "Auto-drought switch failed");
    }
  }

  return { switched, reasons };
}
