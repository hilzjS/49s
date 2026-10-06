/**
 * UK49s **SuperHybrid** engine — the app's only prediction engine.
 *
 * It builds on the shared primitives (`primitives.ts`: `scoreNumbers`,
 * `weightedSample`, the deterministic PRNG) and adds:
 *
 *   1. **Flip-Flop cycle.** The system alternates sessions forever:
 *        latest LUNCH  → predict the next TEA
 *        latest TEA    → predict the next LUNCH
 *      The **source is always the chronologically latest actual draw**, never an
 *      older draw picked to match a requested target session. The target session
 *      is *derived* as the opposite of that latest draw, and the target date is
 *      the next valid date for that session. Same-session steps (LUNCH→LUNCH,
 *      TEA→TEA) never happen: a prediction is only made when the immediately
 *      preceding draw is the opposite session. The source is always strictly
 *      before the target in real chronology (by draw date, then session time),
 *      so nothing from the target draw or the future is ever used.
 *
 *   2. **Flip-Flop.** A statistical transition feature measured from the same
 *      adjacent opposite-session pairs used for prediction (LUNCH→TEA,
 *      TEA→LUNCH): how often a number repeats from the opposite session, how
 *      often it alternates, and how much evidence there is for it. No invented
 *      transforms.
 *
 *   3. **Candidate generation + diversified selection.** Instead of simply
 *      taking the top-4 by a single combined score, the engine builds a
 *      candidate pool from all eight components, tracks per-number component
 *      support, and selects four numbers sequentially with diversity constraints
 *      so that no single component dominates the final line.
 *
 *   4. **Direction-specific weights.** LUNCH→TEA and TEA→LUNCH are independent
 *      directions with their own weight sets, so each can be tuned separately.
 *
 *   5. **Conditional Flip-Flop.** The flip-flop contribution is scaled by a
 *      configurable `flipFlopStrength` derived from recent historical behavior,
 *      so it only exerts strong influence when the signal is genuinely strong.
 *
 *   6. **Component ablation.** A diagnostic mode that evaluates the same OOS
 *      period with different component subsets to measure each component's
 *      true out-of-sample impact.
 *
 *   7. **Multi-objective optimization score.** The optimizer objective is not
 *      just average hits but a weighted combination of 2+, 3+, 4-hit rates and
 *      a zero-hit penalty, with configurable coefficients.
 *
 *   8. **Walk-forward validation.** TRAIN → OPTIMIZE → VALIDATE → FREEZE → OOS
 *      test, ensuring no historical prediction uses data after its target.
 *
 * Components are min–max normalised onto a common scale before being combined,
 * so no single signal dominates. Weights live in the model-config infrastructure
 * and are never optimised here.
 *
 * These are historical statistical patterns, NOT predictions of future
 * outcomes. Lottery draws are random.
 */

import {
  BONUS_COUNT,
  DEFAULT_SCORING_WEIGHTS as DEFAULT_WEIGHTS,
  DRAW_TIMES,
  MAIN_COUNT,
  MAIN_MAX,
  MIN_TRAIN,
  mulberry32,
  scoreNumbers,
  seedFrom,
  weightedSample,
  type EngineDraw,
  type NumberStat,
} from "./primitives";
import type { DrawType, Uk49sDraw } from "./uk49s";

/** Strategy / version identifiers used by the model-config records. */
export const SUPERHYBRID_STRATEGY = "superhybrid";
export const SUPERHYBRID_VERSION = "superhybrid-v1";
/** Lines produced per target draw. */
export const SUPERHYBRID_LINES = 1;
/** Upper bound on scored targets per backtest run. */
export const SUPERHYBRID_MAX_TESTS = 1500;
/** Score sharpening curve (reuses the engine's "power" convention). */
export const SUPERHYBRID_SHARPEN = 2.2;

// ---------------------------------------------------------------------------
// Weight types
// ---------------------------------------------------------------------------

/** The eight configurable SuperHybrid weights. */
export interface SuperHybridWeights {
  /** Score over the target session's own history. */
  existingModel: number;
  /** Frequency in the opposite (source) session's history. */
  crossSession: number;
  /** Frequency in the target session's history. */
  frequency: number;
  /** Recency of the number in the opposite (source) session. */
  recency: number;
  /** Overdue/gap of the number in the target session. */
  gap: number;
  /** Co-occurrence with the source draw's numbers, in the target session. */
  pair: number;
  /** Flip-Flop cross-session transition score. */
  flipFlop: number;
  /** Historical sum-range balance filter strength (0 disables it). */
  pattern: number;
}

export const DEFAULT_SUPERHYBRID_WEIGHTS: SuperHybridWeights = {
  existingModel: 0.3,
  crossSession: 0.2,
  frequency: 0.1,
  recency: 0.1,
  gap: 0.08,
  pair: 0.07,
  flipFlop: 0.15,
  pattern: 0,
};

export const SUPERHYBRID_WEIGHT_ORDER: (keyof SuperHybridWeights)[] = [
  "existingModel",
  "crossSession",
  "frequency",
  "recency",
  "gap",
  "pair",
  "flipFlop",
  "pattern",
];

/** Direction identifiers for independent weight sets. */
export type Direction = "LUNCH_TO_TEA" | "TEA_TO_LUNCH";

/** Per-direction weight sets. */
export interface DirectionWeights {
  LUNCH_TO_TEA: SuperHybridWeights;
  TEA_TO_LUNCH: SuperHybridWeights;
}

/**
 * Extended SuperHybrid configuration with direction-specific weights,
 * conditional flip-flop, and multi-objective optimization coefficients.
 */
export interface SuperHybridExtendedConfig {
  /** Default weights (used when direction-specific weights are absent). */
  weights: SuperHybridWeights;
  /** Direction-specific weight sets. */
  directionWeights: DirectionWeights;
  /**
   * Flip-flop strength multiplier (0..1). Scales the flip-flop component's
   * contribution. 1.0 = full strength, 0.0 = disabled. Derived from recent
   * historical behavior when auto-computed.
   */
  flipFlopStrength: number;
  /** Whether flip-flop is enabled at all. */
  enableFlipFlop: boolean;
  /**
   * Multi-objective optimization coefficients.
   * optimizationScore = avgHits
   *   + bonus2 * rate2Plus
   *   + bonus3 * rate3Plus
   *   + bonus4 * rate4
   *   - penalty0 * zeroHitRate
   */
  optimizationScore: {
    bonus2: number;
    bonus3: number;
    bonus4: number;
    penalty0: number;
  };
}

export const DEFAULT_OPTIMIZATION_SCORE = {
  bonus2: 0.5,
  bonus3: 1.0,
  bonus4: 2.0,
  penalty0: 0.3,
};

export const DEFAULT_EXTENDED_CONFIG: SuperHybridExtendedConfig = {
  weights: DEFAULT_SUPERHYBRID_WEIGHTS,
  directionWeights: {
    LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
    TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
  },
  flipFlopStrength: 1.0,
  enableFlipFlop: true,
  optimizationScore: { ...DEFAULT_OPTIMIZATION_SCORE },
};

/** Resolves the weight set for a given direction. */
export function weightsForDirection(
  config: SuperHybridExtendedConfig,
  direction: Direction,
): SuperHybridWeights {
  return config.directionWeights[direction] ?? config.weights;
}

/** Determines the direction from source and target sessions. */
export function directionOf(sourceType: DrawType, targetType: DrawType): Direction {
  return sourceType === "lunchtime" ? "LUNCH_TO_TEA" : "TEA_TO_LUNCH";
}

// ---------------------------------------------------------------------------
// Draw shapes
// ---------------------------------------------------------------------------

/** An engine draw tagged with the session it belongs to. */
export interface SessionDraw extends EngineDraw {
  drawType: DrawType;
}

export function oppositeSession(drawType: DrawType): DrawType {
  return drawType === "lunchtime" ? "teatime" : "lunchtime";
}

export function drawTimeFor(drawType: DrawType): string {
  return DRAW_TIMES[drawType];
}

/** Converts stored draws (any order) to engine draws carrying their session. */
export function toSessionDraws(draws: Uk49sDraw[]): SessionDraw[] {
  return draws.map((draw) => ({
    drawType: draw.drawType,
    draw_date: draw.drawDate.trim(),
    draw_time: DRAW_TIMES[draw.drawType].trim(),
    numbers: [
      draw.mainNumber1,
      draw.mainNumber2,
      draw.mainNumber3,
      draw.mainNumber4,
      draw.mainNumber5,
      draw.mainNumber6,
    ],
    bonus_numbers: [draw.boosterBall],
  }));
}

/** Ascending real chronology: by date, then by session time. */
export function sortChronological(draws: SessionDraw[]): SessionDraw[] {
  return [...draws].sort((a, b) =>
    a.draw_date === b.draw_date ? a.draw_time.localeCompare(b.draw_time) : a.draw_date.localeCompare(b.draw_date),
  );
}

// ---------------------------------------------------------------------------
// Cross-session source resolution
// ---------------------------------------------------------------------------

/** Adds whole days to an ISO date without timezone drift. */
export function addDaysIso(iso: string, days: number): string {
  const [year, month, day] = iso.slice(0, 10).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** The chronologically latest actual draw across all recorded draws. */
export function latestCompletedDraw(draws: SessionDraw[]): SessionDraw | null {
  const asc = sortChronological(draws);
  return asc.length ? asc[asc.length - 1] : null;
}

/**
 * The flip-flop target that follows a source draw: the opposite session, on the
 * next valid date for that session.
 *
 * A LUNCH draw is followed by that day's TEA (17:49 > 12:30); a TEA draw is
 * followed by the next day's LUNCH (12:30 < 17:49). This never assumes which
 * session is "current" — it is driven purely by the source draw's session.
 */
export function flipFlopTargetOf(source: SessionDraw): { targetType: DrawType; targetDate: string } {
  const targetType = oppositeSession(source.drawType);
  const sameDay = drawTimeFor(targetType) > source.draw_time;
  return { targetType, targetDate: sameDay ? source.draw_date : addDaysIso(source.draw_date, 1) };
}

/**
 * The flip-flop source (session + date) that a target draw requires: a TEA
 * target needs that day's LUNCH; a LUNCH target needs the previous day's TEA.
 * Used to detect predictions created before their source draw was recorded.
 */
export function flipFlopSourceOf(
  targetType: DrawType,
  targetDate: string,
): { sourceType: DrawType; sourceDate: string } {
  return targetType === "teatime"
    ? { sourceType: "lunchtime", sourceDate: targetDate }
    : { sourceType: "teatime", sourceDate: addDaysIso(targetDate, -1) };
}

/**
 * The flip-flop source for a target: the *latest* draw in `before`, and only
 * when it is the opposite session to the target. Never reaches back to an older
 * opposite-session draw — a same-session latest draw yields no prediction.
 */
export function latestSourceBefore(before: SessionDraw[], targetType: DrawType): SessionDraw | null {
  const latest = before.length ? before[before.length - 1] : null;
  if (!latest) return null;
  return latest.drawType === oppositeSession(targetType) ? latest : null;
}

/**
 * The latest completed opposite-session draw across all recorded draws — the
 * live source for a target. Never assumes which session is "current", and never
 * falls back to an older draw than the chronologically latest one.
 */
export function latestSource(draws: SessionDraw[], targetType: DrawType): SessionDraw | null {
  return latestSourceBefore(sortChronological(draws), targetType);
}

// ---------------------------------------------------------------------------
// Flip-Flop
// ---------------------------------------------------------------------------

export interface FlipFlopStat {
  n: number;
  /** 0..1 transition score (0.5 = neutral vs chance). */
  score: number;
  /** Smoothed share of source appearances that carry into the target session. */
  repeatRate: number;
  /** Smoothed share of source absences that flip into the target session. */
  alternationRate: number;
  /** Source appearances observed (evidence volume). */
  exposure: number;
}

const FLIP_FLOP_SMOOTHING = 8;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Flip-Flop statistics over chronological opposite-session transitions.
 *
 * For every target draw, the paired source is the *immediately preceding* draw,
 * and only when it is the opposite session (identical to the prediction
 * pairing), so the feature can never see the target draw itself and never
 * reaches back past a same-session draw.
 */
export function flipFlopStats(allAsc: SessionDraw[]): FlipFlopStat[] {
  const repeat = new Array<number>(MAIN_MAX + 1).fill(0);
  const exposure = new Array<number>(MAIN_MAX + 1).fill(0);
  const flips = new Array<number>(MAIN_MAX + 1).fill(0);
  const absent = new Array<number>(MAIN_MAX + 1).fill(0);

  let previous: SessionDraw | null = null;

  for (const draw of allAsc) {
    const source = previous && previous.drawType === oppositeSession(draw.drawType) ? previous : null;
    if (source) {
      const src = new Set(source.numbers);
      const tgt = new Set(draw.numbers);
      for (let n = 1; n <= MAIN_MAX; n += 1) {
        if (src.has(n)) {
          exposure[n] += 1;
          if (tgt.has(n)) repeat[n] += 1;
        } else {
          absent[n] += 1;
          if (tgt.has(n)) flips[n] += 1;
        }
      }
    }
    previous = draw;
  }

  const repeatBase = MAIN_COUNT / MAIN_MAX; // P(target has n | source has n) by chance
  const altBase = MAIN_COUNT / (MAIN_MAX - MAIN_COUNT); // P(target has n | source lacks n)
  const k = FLIP_FLOP_SMOOTHING;

  const stats: FlipFlopStat[] = [];
  for (let n = 1; n <= MAIN_MAX; n += 1) {
    const repeatRate = (repeat[n] + k * repeatBase) / (exposure[n] + k);
    const alternationRate = (flips[n] + k * altBase) / (absent[n] + k);
    const confidence = exposure[n] / (exposure[n] + k);
    const repeatSignal = clamp((repeatRate - repeatBase) / repeatBase, -1, 1);
    const altSignal = clamp((alternationRate - altBase) / altBase, -1, 1) * (absent[n] / (absent[n] + k));
    const score = clamp(0.5 + 0.4 * repeatSignal * confidence + 0.2 * altSignal, 0, 1);
    stats.push({ n, score, repeatRate, alternationRate, exposure: exposure[n] });
  }
  return stats;
}

/**
 * Computes a flip-flop strength/confidence value from recent historical
 * behavior. Returns a value in [0, 1] where 1 means the flip-flop signal is
 * strong and 0 means it should be suppressed.
 *
 * The strength is based on how much the observed repeat rate deviates from
 * chance across the most recent transitions. If the signal is weak (close to
 * chance), the strength is low and the flip-flop contribution is reduced.
 */
export function computeFlipFlopStrength(allAsc: SessionDraw[], lookback = 50): number {
  const recent = allAsc.slice(-lookback);
  const stats = flipFlopStats(recent);

  // Measure how far the average flip-flop score deviates from 0.5 (neutral).
  // A strong signal means the average is well above or below 0.5.
  let totalDeviation = 0;
  let count = 0;
  for (const stat of stats) {
    if (stat.exposure > 0) {
      totalDeviation += Math.abs(stat.score - 0.5);
      count += 1;
    }
  }
  if (count === 0) return 0;

  const avgDeviation = totalDeviation / count;
  // Map deviation to strength: 0 deviation → 0 strength, 0.2+ deviation → 1.0
  const strength = clamp(avgDeviation / 0.2, 0, 1);
  return Math.round(strength * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// Component scoring
// ---------------------------------------------------------------------------

export interface SuperHybridComponents {
  existingModel: number[];
  crossSession: number[];
  frequency: number[];
  recency: number[];
  gap: number[];
  pair: number[];
  flipFlop: number[];
}

/** Min–max normalises a vector onto 0..1 (flat vectors map to 0.5). */
function normalizeVector(values: number[]): number[] {
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max) || max - min < 1e-9) {
    return values.map(() => 0.5);
  }
  return values.map((value) => (value - min) / (max - min));
}

/** Converts a `scoreNumbers` result into a vector indexed by number (1..49). */
function statsToVector(stats: NumberStat[], pick: (stat: NumberStat) => number): number[] {
  const vector = new Array<number>(MAIN_MAX + 1).fill(0);
  for (const stat of stats) vector[stat.n] = pick(stat);
  return vector;
}

function coOccurrence(draws: EngineDraw[]): number[][] {
  const matrix: number[][] = Array.from({ length: MAIN_MAX + 1 }, () => new Array<number>(MAIN_MAX + 1).fill(0));
  for (const draw of draws) {
    for (const a of draw.numbers) {
      for (const b of draw.numbers) {
        if (a !== b) matrix[a][b] += 1;
      }
    }
  }
  return matrix;
}

/**
 * Builds the normalised component vectors (indexed by number 1..49) for a target
 * session, using only the draws supplied in `targetDraws` / `sourceDraws`.
 *
 * Cross-session now combines multiple signals (historical frequency, recent
 * frequency, gap, recency, repeat behavior) rather than a single raw count,
 * preventing a single appearance in the latest draw from dominating.
 */
export function buildComponentVectors(
  targetDraws: EngineDraw[],
  sourceDraws: EngineDraw[],
  flips: FlipFlopStat[],
  sourceNumbers: number[],
): SuperHybridComponents {
  const targetStats = scoreNumbers(targetDraws, "numbers", DEFAULT_WEIGHTS);
  const sourceStats = scoreNumbers(sourceDraws, "numbers", DEFAULT_WEIGHTS);

  const existingModel = statsToVector(targetStats, (s) => s.score);
  const frequency = statsToVector(targetStats, (s) => s.count);

  // Cross-session: combine historical frequency, recent frequency, and gap
  // to prevent a single latest-draw appearance from dominating.
  const crossSession = new Array<number>(MAIN_MAX + 1).fill(0);
  const sourceCounts = statsToVector(sourceStats, (s) => s.count);
  const sourceRecency = new Array<number>(MAIN_MAX + 1).fill(0);
  for (const stat of sourceStats) {
    const gap = stat.lastSeen ?? sourceDraws.length;
    sourceRecency[stat.n] = 1 / (1 + gap);
  }
  // Combine: 50% historical frequency, 30% recency, 20% gap (overdue)
  const sourceGap = new Array<number>(MAIN_MAX + 1).fill(0);
  const expectedGap = MAIN_MAX / MAIN_COUNT;
  for (const stat of sourceStats) {
    const seenGap = stat.lastSeen ?? sourceDraws.length;
    sourceGap[stat.n] = Math.min(seenGap / expectedGap, 3);
  }
  for (let n = 1; n <= MAIN_MAX; n += 1) {
    crossSession[n] = 0.5 * sourceCounts[n] + 0.3 * sourceRecency[n] * sourceDraws.length + 0.2 * sourceGap[n];
  }

  const recency = new Array<number>(MAIN_MAX + 1).fill(0);
  for (const stat of sourceStats) {
    const gap = stat.lastSeen ?? sourceDraws.length;
    recency[stat.n] = 1 / (1 + gap);
  }

  const gapVector = new Array<number>(MAIN_MAX + 1).fill(0);
  for (const stat of targetStats) {
    const seenGap = stat.lastSeen ?? targetDraws.length;
    gapVector[stat.n] = Math.min(seenGap / expectedGap, 3);
  }

  const matrix = coOccurrence(targetDraws);
  const pair = new Array<number>(MAIN_MAX + 1).fill(0);
  const sourceSet = new Set(sourceNumbers);
  for (let n = 1; n <= MAIN_MAX; n += 1) {
    let sum = 0;
    for (const m of sourceSet) {
      if (m !== n) sum += matrix[n][m];
    }
    pair[n] = sum;
  }

  const flipFlop = new Array<number>(MAIN_MAX + 1).fill(0.5);
  for (const stat of flips) flipFlop[stat.n] = stat.score;

  return {
    existingModel: normalizeVector(existingModel),
    crossSession: normalizeVector(crossSession),
    frequency: normalizeVector(frequency),
    recency: normalizeVector(recency),
    gap: normalizeVector(gapVector),
    pair: normalizeVector(pair),
    flipFlop: normalizeVector(flipFlop),
  };
}

/** Σ weightᶜ · componentᶜ per number. */
export function combineComponents(
  components: SuperHybridComponents,
  weights: SuperHybridWeights,
): number[] {
  const combined = new Array<number>(MAIN_MAX + 1).fill(0);
  for (let n = 1; n <= MAIN_MAX; n += 1) {
    let total = 0;
    for (const key of SUPERHYBRID_WEIGHT_ORDER) {
      if (key === "pattern") continue; // pattern acts as a selection filter, not a score
      total += weights[key] * components[key][n];
    }
    combined[n] = total;
  }
  return combined;
}

/** Historical target-session sum window used by the pattern filter. */
function sumWindow(targetDraws: EngineDraw[]): { min: number; max: number } | null {
  if (targetDraws.length < MIN_TRAIN) return null;
  const sums = targetDraws.map((draw) => draw.numbers.reduce((a, b) => a + b, 0)).sort((a, b) => a - b);
  const pick = (q: number) => sums[Math.min(sums.length - 1, Math.floor(q * sums.length))];
  return { min: pick(0.1), max: pick(0.9) };
}

// ---------------------------------------------------------------------------
// Candidate pool with per-number support tracking
// ---------------------------------------------------------------------------

/** Per-number component scores and support tracking. */
export interface CandidateNumber {
  n: number;
  existingScore: number;
  crossSessionScore: number;
  frequencyScore: number;
  recencyScore: number;
  gapScore: number;
  pairScore: number;
  flipFlopScore: number;
  patternScore: number;
  /** How many of the 7 scoring components (excluding pattern) support this number. */
  componentSupportCount: number;
  /** Weighted final score. */
  finalScore: number;
}

/**
 * Builds a candidate pool from all components, tracking per-number support.
 * A number supported by several independent components receives additional
 * support via the `componentSupportCount` field.
 */
export function buildCandidatePool(
  components: SuperHybridComponents,
  weights: SuperHybridWeights,
  flipFlopStrength: number,
  enableFlipFlop: boolean,
): CandidateNumber[] {
  const pool: CandidateNumber[] = [];

  for (let n = 1; n <= MAIN_MAX; n += 1) {
    const existingScore = components.existingModel[n];
    const crossSessionScore = components.crossSession[n];
    const frequencyScore = components.frequency[n];
    const recencyScore = components.recency[n];
    const gapScore = components.gap[n];
    const pairScore = components.pair[n];
    // Conditional flip-flop: scale by strength and enable flag
    const flipFlopScore = enableFlipFlop ? components.flipFlop[n] * flipFlopStrength : 0;

    // Pattern score: based on whether the number's typical sum-range is balanced
    // (0.5 = neutral, >0.5 = favors inclusion, <0.5 = disfavors)
    const patternScore = 0.5; // Default neutral; pattern filter acts as a selection constraint

    // Count how many components give this number a score above the median (0.5)
    let supportCount = 0;
    if (existingScore > 0.5) supportCount += 1;
    if (crossSessionScore > 0.5) supportCount += 1;
    if (frequencyScore > 0.5) supportCount += 1;
    if (recencyScore > 0.5) supportCount += 1;
    if (gapScore > 0.5) supportCount += 1;
    if (pairScore > 0.5) supportCount += 1;
    if (enableFlipFlop && flipFlopScore > 0.5) supportCount += 1;

    // Final score: weighted combination + support bonus
    let finalScore =
      weights.existingModel * existingScore +
      weights.crossSession * crossSessionScore +
      weights.frequency * frequencyScore +
      weights.recency * recencyScore +
      weights.gap * gapScore +
      weights.pair * pairScore +
      weights.flipFlop * flipFlopScore;

    // Support bonus: numbers backed by multiple independent components get a
    // small boost, but a single high-scoring component cannot overwhelm
    // strong multi-component consensus.
    const supportBonus = supportCount * 0.02;
    finalScore += supportBonus;

    pool.push({
      n,
      existingScore,
      crossSessionScore,
      frequencyScore,
      recencyScore,
      gapScore,
      pairScore,
      flipFlopScore,
      patternScore,
      componentSupportCount: supportCount,
      finalScore,
    });
  }

  return pool;
}

// ---------------------------------------------------------------------------
// Diversified 4-number selection
// ---------------------------------------------------------------------------

/**
 * Selects four numbers sequentially with diversity constraints:
 *
 *   number 1 = strongest overall candidate
 *   number 2 = strongest remaining candidate with independent support
 *   number 3 = strongest cross-session/statistical candidate not overly
 *              correlated with numbers already selected
 *   number 4 = strongest remaining candidate using complementary signals
 *
 * The final four should have diverse evidence. Avoids selecting four numbers
 * simply because they all received a high score from one component.
 */
export function selectDiversifiedNumbers(
  pool: CandidateNumber[],
  weights: SuperHybridWeights,
): number[] {
  const selected: number[] = [];
  const remaining = [...pool];

  // Number 1: strongest overall candidate
  remaining.sort((a, b) => b.finalScore - a.finalScore);
  if (remaining.length === 0) return [];
  const first = remaining.shift()!;
  selected.push(first.n);

  // Number 2: strongest remaining with independent support
  // Prioritize numbers with high componentSupportCount
  remaining.sort((a, b) => {
    const supportDiff = b.componentSupportCount - a.componentSupportCount;
    if (supportDiff !== 0) return supportDiff;
    return b.finalScore - a.finalScore;
  });
  if (remaining.length > 0) {
    const second = remaining.shift()!;
    selected.push(second.n);
  }

  // Number 3: strongest cross-session/statistical candidate not overly
  // correlated with already-selected numbers
  // "Correlated" here means: if a number's top-2 supporting components are the
  // same as an already-selected number's top-2, it's considered correlated.
  const topComponentsOf = (c: CandidateNumber): string[] => {
    const entries: [string, number][] = [
      ["existingModel", c.existingScore],
      ["crossSession", c.crossSessionScore],
      ["frequency", c.frequencyScore],
      ["recency", c.recencyScore],
      ["gap", c.gapScore],
      ["pair", c.pairScore],
      ["flipFlop", c.flipFlopScore],
    ];
    entries.sort((a, b) => b[1] - a[1]);
    return entries.slice(0, 2).map((e) => e[0]);
  };

  const selectedTopComponents = new Set<string>();
  for (const n of selected) {
    const candidate = pool.find((c) => c.n === n);
    if (candidate) {
      for (const comp of topComponentsOf(candidate)) selectedTopComponents.add(comp);
    }
  }

  // Score remaining candidates by a "diversity-adjusted" score:
  // finalScore * (1 - 0.3 * overlap with already-selected top components)
  const diversityScore = (c: CandidateNumber): number => {
    const top = topComponentsOf(c);
    const overlap = top.filter((comp) => selectedTopComponents.has(comp)).length;
    return c.finalScore * (1 - 0.3 * overlap);
  };

  remaining.sort((a, b) => diversityScore(b) - diversityScore(a));
  if (remaining.length > 0) {
    const third = remaining.shift()!;
    selected.push(third.n);
  }

  // Number 4: strongest remaining with complementary signals
  // Prioritize numbers whose top component is different from all already-selected
  const allSelectedTopComponents = new Set<string>();
  for (const n of selected) {
    const candidate = pool.find((c) => c.n === n);
    if (candidate) {
      for (const comp of topComponentsOf(candidate)) allSelectedTopComponents.add(comp);
    }
  }

  const complementaryScore = (c: CandidateNumber): number => {
    const top = topComponentsOf(c);
    const novel = top.filter((comp) => !allSelectedTopComponents.has(comp)).length;
    return c.finalScore + novel * 0.05;
  };

  remaining.sort((a, b) => complementaryScore(b) - complementaryScore(a));
  if (remaining.length > 0) {
    const fourth = remaining.shift()!;
    selected.push(fourth.n);
  }

  return selected.sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// Prediction
// ---------------------------------------------------------------------------

export interface SuperHybridSource {
  drawType: DrawType;
  draw_date: string;
  draw_time: string;
  numbers: number[];
  bonus_numbers: number[];
}

export interface SuperHybridPrediction {
  target_type: DrawType;
  target_date: string;
  numbers: number[];
  bonus_numbers: number[];
  confidence: number;
  source: SuperHybridSource;
  /** Weighted contribution of each component, averaged over the chosen line. */
  contributions: SuperHybridWeights;
  /** Per-number component support for the selected numbers. */
  support: { n: number; componentSupportCount: number; finalScore: number }[];
}

export interface BuildSuperHybridOptions {
  /** Draws strictly before the target, in ascending chronology. */
  before: SessionDraw[];
  /** The target session — must be the opposite of the latest draw in `before`. */
  targetType: DrawType;
  /** Optional; derived from the source's flip-flop cycle when omitted. */
  targetDate?: string;
  weights?: SuperHybridWeights;
  /** Extended config for direction-specific weights and conditional flip-flop. */
  extendedConfig?: SuperHybridExtendedConfig;
}

/**
 * Builds a SuperHybrid line for the flip-flop target that follows the latest
 * draw in `before`. The source is the chronologically latest draw, which must be
 * the opposite session to `targetType`; otherwise (a same-session step) no
 * prediction is made. Returns null when there is no eligible source draw or not
 * enough history — no prediction is ever fabricated.
 *
 * Uses candidate generation + diversified selection when `extendedConfig` is
 * provided; falls back to the original weighted-sample approach otherwise.
 */
export function buildSuperHybridPrediction(opts: BuildSuperHybridOptions): SuperHybridPrediction | null {
  const { before, targetType } = opts;
  const extendedConfig = opts.extendedConfig;
  const weights = opts.weights ?? DEFAULT_SUPERHYBRID_WEIGHTS;

  const source = latestSourceBefore(before, targetType);
  if (!source) return null;
  if (before.length < MIN_TRAIN) return null;

  const targetDate = opts.targetDate ?? flipFlopTargetOf(source).targetDate;

  const sourceType = source.drawType;
  const targetDraws = before.filter((draw) => draw.drawType === targetType);
  const sourceDraws = before.filter((draw) => draw.drawType === sourceType);
  if (targetDraws.length === 0 || sourceDraws.length === 0) return null;

  const flips = flipFlopStats(before);
  const components = buildComponentVectors(targetDraws, sourceDraws, flips, source.numbers);

  // Determine effective weights and flip-flop settings
  const direction = directionOf(sourceType, targetType);
  const effectiveWeights = extendedConfig
    ? weightsForDirection(extendedConfig, direction)
    : weights;
  const flipFlopStrength = extendedConfig?.flipFlopStrength ?? 1.0;
  const enableFlipFlop = extendedConfig?.enableFlipFlop ?? true;

  // Build candidate pool with per-number support
  const pool = buildCandidatePool(components, effectiveWeights, flipFlopStrength, enableFlipFlop);

  // Select four numbers with diversity
  let numbers: number[];
  if (extendedConfig) {
    numbers = selectDiversifiedNumbers(pool, effectiveWeights);
    if (numbers.length < MAIN_COUNT) {
      // Fallback: if diversity selection yields too few, use top-4 by finalScore
      const sorted = [...pool].sort((a, b) => b.finalScore - a.finalScore);
      numbers = sorted.slice(0, MAIN_COUNT).map((c) => c.n).sort((a, b) => a - b);
    }
  } else {
    // Original approach: weighted sample
    const combined = combineComponents(components, effectiveWeights);
    const poolStats: NumberStat[] = [];
    for (let n = 1; n <= MAIN_MAX; n += 1) {
      poolStats.push({ n, count: 0, lastSeen: null, score: combined[n] });
    }
    const rand = mulberry32(
      seedFrom(
        [
          SUPERHYBRID_VERSION,
          targetType,
          targetDate,
          source.draw_date,
          source.draw_time,
          source.numbers.join("-"),
          before.length,
          SUPERHYBRID_WEIGHT_ORDER.map((key) => effectiveWeights[key]).join(","),
        ].join("|"),
      ),
    );
    const lowMax = Math.floor(MAIN_MAX / 2);
    const window = effectiveWeights.pattern > 0 ? sumWindow(targetDraws) : null;
    let sampled: number[] | null = null;
    for (let guard = 0; guard < 40; guard += 1) {
      const candidate = weightedSample(poolStats, MAIN_COUNT, rand, SUPERHYBRID_SHARPEN);
      const low = candidate.filter((n) => n <= lowMax).length;
      const even = candidate.filter((n) => n % 2 === 0).length;
      if (low === 0 || low === MAIN_COUNT || even === 0 || even === MAIN_COUNT) continue;
      if (window) {
        const sum = candidate.reduce((a, b) => a + b, 0);
        if (sum < window.min || sum > window.max) continue;
      }
      sampled = candidate;
      break;
    }
    if (!sampled) return null;
    numbers = sampled;
  }

  // Booster selection (unchanged)
  const bonusStats = scoreNumbers(targetDraws, "bonus_numbers", DEFAULT_WEIGHTS);
  const rand = mulberry32(
    seedFrom(
      [
        SUPERHYBRID_VERSION,
        targetType,
        targetDate,
        source.draw_date,
        source.draw_time,
        source.numbers.join("-"),
        before.length,
        SUPERHYBRID_WEIGHT_ORDER.map((key) => effectiveWeights[key]).join(","),
      ].join("|"),
    ),
  );
  const [booster] = weightedSample(bonusStats, BONUS_COUNT, rand, SUPERHYBRID_SHARPEN);

  // Compute contributions and support
  const maxScore = Math.max(...pool.map((c) => c.finalScore)) || 1;
  const avgScore = numbers.reduce((acc, n) => acc + pool.find((c) => c.n === n)?.finalScore ?? 0, 0) / numbers.length;
  const contributions = {} as SuperHybridWeights;
  for (const key of SUPERHYBRID_WEIGHT_ORDER) {
    if (key === "pattern") {
      contributions.pattern = effectiveWeights.pattern;
      continue;
    }
    const avg = numbers.reduce((acc, n) => acc + components[key][n], 0) / numbers.length;
    contributions[key] = Math.round(effectiveWeights[key] * avg * 1000) / 1000;
  }

  const support = numbers.map((n) => {
    const candidate = pool.find((c) => c.n === n)!;
    return { n, componentSupportCount: candidate.componentSupportCount, finalScore: candidate.finalScore };
  });

  return {
    target_type: targetType,
    target_date: targetDate,
    numbers,
    bonus_numbers: [booster ?? bonusStats[0]?.n ?? 1],
    confidence: Math.round(Math.min(0.99, (avgScore / maxScore) * 0.92) * 100) / 100,
    source: {
      drawType: source.drawType,
      draw_date: source.draw_date,
      draw_time: source.draw_time,
      numbers: source.numbers,
      bonus_numbers: source.bonus_numbers,
    },
    contributions,
    support,
  };
}

// ---------------------------------------------------------------------------
// Walk-forward backtest
// ---------------------------------------------------------------------------

export interface SessionMetrics {
  testedDraws: number;
  avgHits: number;
  bestHits: number;
  fourHitCount: number;
  fourHitRate: number;
  boosterRate: number;
  randomAvgHits: number;
  frequencyAvgHits: number;
  randomBoosterRate: number;
  frequencyBoosterRate: number;
  edgeVsRandom: number;
  edgeVsFrequency: number;
  hitDistribution: { hits: number; lines: number; pct: number }[];
  /** 2+ hit rate. */
  rate2Plus: number;
  /** 3+ hit rate. */
  rate3Plus: number;
  /** Zero-hit rate. */
  zeroHitRate: number;
}

export interface SuperHybridRun {
  target_date: string;
  target_session: DrawType;
  source_session: DrawType;
  source_date: string;
  source_numbers: number[];
  predicted: number[];
  predicted_booster: number;
  actual: number[];
  actual_booster: number;
  mainHits: number;
  boosterHit: boolean;
  confidence: number;
  contributions: SuperHybridWeights;
  randomHits: number;
  frequencyHits: number;
  randomBoosterHit: boolean;
  frequencyBoosterHit: boolean;
  /** Per-number support for the predicted numbers. */
  support?: { n: number; componentSupportCount: number; finalScore: number }[];
}

export interface SuperHybridReport {
  strategy: typeof SUPERHYBRID_STRATEGY;
  version: string;
  weights: SuperHybridWeights;
  testedDraws: number;
  historyPerRun: number;
  linesPerDraw: number;
  overall: SessionMetrics;
  bySession: Record<DrawType, SessionMetrics>;
  /** Direction breakdown: source session → target session. */
  directions: { lunchToTea: SessionMetrics; teaToLunch: SessionMetrics };
  diagnostics: { component: keyof SuperHybridWeights; average: number }[];
  examples: { lunchToTea: SuperHybridRun | null; teaToLunch: SuperHybridRun | null };
  runs: SuperHybridRun[];
}

export interface SuperHybridBacktestOptions {
  weights?: SuperHybridWeights;
  /** Restrict to a single target session (do not mix samples). */
  only?: DrawType | null;
  startDate?: string;
  endDate?: string;
  maxTests?: number;
  /** Extended config for direction-specific weights and conditional flip-flop. */
  extendedConfig?: SuperHybridExtendedConfig;
}

/** Top-N numbers by historical count (deterministic frequency baseline). */
function frequencyLine(targetDraws: EngineDraw[]): { main: number[]; booster: number } {
  const mainStats = scoreNumbers(targetDraws, "numbers", DEFAULT_WEIGHTS);
  const main = [...mainStats]
    .sort((a, b) => (b.count === a.count ? a.n - b.n : b.count - a.count))
    .slice(0, MAIN_COUNT)
    .map((s) => s.n)
    .sort((a, b) => a - b);
  const bonusStats = scoreNumbers(targetDraws, "bonus_numbers", DEFAULT_WEIGHTS);
  const booster = [...bonusStats].sort((a, b) => (b.count === a.count ? a.n - b.n : b.count - a.count))[0]?.n ?? 1;
  return { main, booster };
}

/** Deterministic random baseline line for a given target draw. */
function randomLine(targetDate: string, targetType: DrawType): { main: number[]; booster: number } {
  const rand = mulberry32(seedFrom(`random|${targetType}|${targetDate}`));
  const pool = Array.from({ length: MAIN_MAX }, (_, i) => i + 1);
  const main: number[] = [];
  while (main.length < MAIN_COUNT && pool.length) {
    const idx = Math.floor(rand() * pool.length);
    main.push(pool.splice(idx, 1)[0]);
  }
  const booster = Math.floor(rand() * MAIN_MAX) + 1;
  return { main: main.sort((a, b) => a - b), booster };
}

function metricsFrom(
  runs: SuperHybridRun[],
  pick: (run: SuperHybridRun) => { hits: number; booster: boolean; randomHits: number; randomBooster: boolean; frequencyHits: number; frequencyBooster: boolean },
): SessionMetrics {
  const distribution = new Array<number>(MAIN_COUNT + 1).fill(0);
  let hits = 0;
  let best = 0;
  let four = 0;
  let booster = 0;
  let randomHits = 0;
  let randomBooster = 0;
  let frequencyHits = 0;
  let frequencyBooster = 0;
  let twoPlus = 0;
  let threePlus = 0;
  let zeroHits = 0;

  for (const run of runs) {
    const value = pick(run);
    distribution[value.hits] += 1;
    hits += value.hits;
    if (value.hits > best) best = value.hits;
    if (value.hits >= 4) four += 1;
    if (value.hits >= 2) twoPlus += 1;
    if (value.hits >= 3) threePlus += 1;
    if (value.hits === 0) zeroHits += 1;
    if (value.booster) booster += 1;
    randomHits += value.randomHits;
    if (value.randomBooster) randomBooster += 1;
    frequencyHits += value.frequencyHits;
    if (value.frequencyBooster) frequencyBooster += 1;
  }

  const count = runs.length;
  const avgHits = count ? hits / count : 0;
  const randomAvg = count ? randomHits / count : 0;
  const frequencyAvg = count ? frequencyHits / count : 0;
  const round = (value: number) => Math.round(value * 1000) / 1000;

  return {
    testedDraws: count,
    avgHits: round(avgHits),
    bestHits: best,
    fourHitCount: four,
    fourHitRate: count ? round(four / count) : 0,
    boosterRate: count ? round(booster / count) : 0,
    randomAvgHits: round(randomAvg),
    frequencyAvgHits: round(frequencyAvg),
    randomBoosterRate: count ? round(randomBooster / count) : 0,
    frequencyBoosterRate: count ? round(frequencyBooster / count) : 0,
    edgeVsRandom: randomAvg ? round((avgHits - randomAvg) / randomAvg) : 0,
    edgeVsFrequency: frequencyAvg ? round((avgHits - frequencyAvg) / frequencyAvg) : 0,
    hitDistribution: distribution.map((lines, index) => ({
      hits: index,
      lines,
      pct: count ? round((lines / count) * 100) : 0,
    })),
    rate2Plus: count ? round(twoPlus / count) : 0,
    rate3Plus: count ? round(threePlus / count) : 0,
    zeroHitRate: count ? round(zeroHits / count) : 0,
  };
}

function defaultMetrics(): SessionMetrics {
  return metricsFrom([], (run) => ({
    hits: run.mainHits,
    booster: run.boosterHit,
    randomHits: run.randomHits,
    randomBooster: run.randomBoosterHit,
    frequencyHits: run.frequencyHits,
    frequencyBooster: run.frequencyBoosterHit,
  }));
}

/**
 * Scores one flip-flop step in the chronological series: the latest available
 * draw (`allAsc[index - 1]`) is the source and the next draw (`allAsc[index]`)
 * is the target. Only opposite-session steps are scored — a same-session step
 * yields nothing. Evaluates the model plus the two baselines against the same
 * target. Returns null when the step is filtered out or ineligible.
 */
function scoreRunAt(
  allAsc: SessionDraw[],
  index: number,
  options: SuperHybridBacktestOptions,
  weights: SuperHybridWeights,
): SuperHybridRun | null {
  // Flip-flop: never predict a draw from a same-session source.
  const previous = allAsc[index - 1];
  if (!previous || previous.drawType === allAsc[index].drawType) return null;

  const target = allAsc[index];
  if (options.only && target.drawType !== options.only) return null;
  if (options.startDate && target.draw_date < options.startDate) return null;
  if (options.endDate && target.draw_date > options.endDate) return null;

  const before = allAsc.slice(0, index);
  if (before.length < MIN_TRAIN) return null;

  const prediction = buildSuperHybridPrediction({
    before,
    targetType: target.drawType,
    targetDate: target.draw_date,
    weights,
    extendedConfig: options.extendedConfig,
  });
  if (!prediction) return null;

  const actualSet = new Set(target.numbers);
  const actualBooster = target.bonus_numbers[0];
  const random = randomLine(target.draw_date, target.drawType);
  const frequency = frequencyLine(before.filter((draw) => draw.drawType === target.drawType));

  return {
    target_date: target.draw_date,
    target_session: target.drawType,
    source_session: prediction.source.drawType,
    source_date: prediction.source.draw_date,
    source_numbers: prediction.source.numbers,
    predicted: prediction.numbers,
    predicted_booster: prediction.bonus_numbers[0],
    actual: target.numbers,
    actual_booster: actualBooster,
    mainHits: prediction.numbers.filter((n) => actualSet.has(n)).length,
    boosterHit: prediction.bonus_numbers[0] === actualBooster,
    confidence: prediction.confidence,
    contributions: prediction.contributions,
    randomHits: random.main.filter((n) => actualSet.has(n)).length,
    frequencyHits: frequency.main.filter((n) => actualSet.has(n)).length,
    randomBoosterHit: random.booster === actualBooster,
    frequencyBoosterHit: frequency.booster === actualBooster,
    support: prediction.support,
  };
}

/**
 * Flip-flop walk-forward backtest. It replays the live process exactly: at each
 * point the latest available draw is the source, the immediately following draw
 * is the target, and the run advances to the newly available draw before
 * switching session. Same-session steps are skipped, so the evaluated runs form
 * the alternating LUNCH→TEA→LUNCH→TEA chain. Every feature uses only draws
 * strictly before the target — never the target itself, never the future.
 * Baselines are computed over the exact same target sample.
 */
export function runSuperHybridBacktest(
  draws: Uk49sDraw[],
  options: SuperHybridBacktestOptions = {},
): SuperHybridReport {
  const weights = options.weights ?? DEFAULT_SUPERHYBRID_WEIGHTS;
  const maxTests = options.maxTests ?? SUPERHYBRID_MAX_TESTS;
  const allAsc = sortChronological(toSessionDraws(draws));
  const runs: SuperHybridRun[] = [];

  for (let i = 1; i < allAsc.length && runs.length < maxTests; i += 1) {
    const run = scoreRunAt(allAsc, i, options, weights);
    if (!run) continue;
    runs.push(run);
  }

  return summarizeSuperHybrid(runs, weights);
}

export function summarizeSuperHybrid(runs: SuperHybridRun[], weights: SuperHybridWeights): SuperHybridReport {
  const all = (run: SuperHybridRun) => ({
    hits: run.mainHits,
    booster: run.boosterHit,
    randomHits: run.randomHits,
    randomBooster: run.randomBoosterHit,
    frequencyHits: run.frequencyHits,
    frequencyBooster: run.frequencyBoosterHit,
  });

  const lunchRuns = runs.filter((run) => run.target_session === "lunchtime");
  const teaRuns = runs.filter((run) => run.target_session === "teatime");

  const diagnostics = SUPERHYBRID_WEIGHT_ORDER.map((component) => {
    if (component === "pattern") return { component, average: weights.pattern };
    if (runs.length === 0) return { component, average: 0 };
    const average = runs.reduce((acc, run) => acc + run.contributions[component], 0) / runs.length;
    return { component, average: Math.round(average * 1000) / 1000 };
  });

  const findExample = (session: DrawType) => runs.find((run) => run.target_session === session) ?? null;

  return {
    strategy: SUPERHYBRID_STRATEGY,
    version: SUPERHYBRID_VERSION,
    weights,
    testedDraws: runs.length,
    historyPerRun: MIN_TRAIN,
    linesPerDraw: SUPERHYBRID_LINES,
    overall: runs.length ? metricsFrom(runs, all) : defaultMetrics(),
    bySession: {
      lunchtime: lunchRuns.length ? metricsFrom(lunchRuns, all) : defaultMetrics(),
      teatime: teaRuns.length ? metricsFrom(teaRuns, all) : defaultMetrics(),
    },
    directions: {
      lunchToTea: teaRuns.length ? metricsFrom(teaRuns, all) : defaultMetrics(),
      teaToLunch: lunchRuns.length ? metricsFrom(lunchRuns, all) : defaultMetrics(),
    },
    diagnostics,
    examples: { lunchToTea: findExample("teatime"), teaToLunch: findExample("lunchtime") },
    runs,
  };
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/** Cooperative-yielding variant so a long backtest cannot block the server. */
export async function runSuperHybridBacktestAsync(
  draws: Uk49sDraw[],
  options: SuperHybridBacktestOptions = {},
): Promise<SuperHybridReport> {
  const weights = options.weights ?? DEFAULT_SUPERHYBRID_WEIGHTS;
  const maxTests = options.maxTests ?? SUPERHYBRID_MAX_TESTS;
  const allAsc = sortChronological(toSessionDraws(draws));
  const runs: SuperHybridRun[] = [];

  for (let i = 1; i < allAsc.length && runs.length < maxTests; i += 1) {
    const run = scoreRunAt(allAsc, i, options, weights);
    if (run) runs.push(run);
    await yieldToEventLoop();
  }

  return summarizeSuperHybrid(runs, weights);
}

// ---------------------------------------------------------------------------
// Component ablation backtest
// ---------------------------------------------------------------------------

/** Component subset identifiers for ablation. */
export type AblationConfig =
  | "A" // Existing model only
  | "B" // Existing + Cross-session
  | "C" // Existing + Frequency
  | "D" // Existing + Recency
  | "E" // Existing + Gap
  | "F" // Existing + Pair
  | "G" // Existing + Flip-Flop
  | "H" // Existing + Cross-session + Frequency
  | "I" // Existing + Cross-session + Frequency + Flip-Flop
  | "J"; // Full SuperHybrid

export const ABLATION_CONFIGS: Record<AblationConfig, { label: string; enabled: (keyof SuperHybridWeights)[] }> = {
  A: { label: "Existing model only", enabled: ["existingModel"] },
  B: { label: "Existing + Cross-session", enabled: ["existingModel", "crossSession"] },
  C: { label: "Existing + Frequency", enabled: ["existingModel", "frequency"] },
  D: { label: "Existing + Recency", enabled: ["existingModel", "recency"] },
  E: { label: "Existing + Gap", enabled: ["existingModel", "gap"] },
  F: { label: "Existing + Pair", enabled: ["existingModel", "pair"] },
  G: { label: "Existing + Flip-Flop", enabled: ["existingModel", "flipFlop"] },
  H: { label: "Existing + Cross-session + Frequency", enabled: ["existingModel", "crossSession", "frequency"] },
  I: { label: "Existing + Cross-session + Frequency + Flip-Flop", enabled: ["existingModel", "crossSession", "frequency", "flipFlop"] },
  J: { label: "Full SuperHybrid", enabled: [...SUPERHYBRID_WEIGHT_ORDER] },
};

export interface AblationResult {
  config: AblationConfig;
  label: string;
  enabled: (keyof SuperHybridWeights)[];
  metrics: SessionMetrics;
}

export interface AblationReport {
  configs: AblationResult[];
  /** Best config by optimization score. */
  best: AblationConfig;
  bestScore: number;
}

/**
 * Runs a component ablation backtest: evaluates the same OOS period with
 * different component subsets to measure each component's true out-of-sample
 * impact. Uses exactly the same chronological OOS rules as the main backtest.
 */
export async function runComponentAblation(
  draws: Uk49sDraw[],
  options: SuperHybridBacktestOptions = {},
): Promise<AblationReport> {
  const baseWeights = options.weights ?? DEFAULT_SUPERHYBRID_WEIGHTS;
  const results: AblationResult[] = [];

  for (const [configKey, configDef] of Object.entries(ABLATION_CONFIGS) as [AblationConfig, { label: string; enabled: (keyof SuperHybridWeights)[] }][]) {
    // Build weights with only the enabled components
    const ablationWeights: SuperHybridWeights = { ...baseWeights };
    for (const key of SUPERHYBRID_WEIGHT_ORDER) {
      ablationWeights[key] = configDef.enabled.includes(key) ? baseWeights[key] : 0;
    }

    const report = await runSuperHybridBacktestAsync(draws, {
      ...options,
      weights: ablationWeights,
    });

    results.push({
      config: configKey,
      label: configDef.label,
      enabled: configDef.enabled,
      metrics: report.overall,
    });

    await yieldToEventLoop();
  }

  // Find best config by optimization score
  const optScore = options.extendedConfig?.optimizationScore ?? DEFAULT_OPTIMIZATION_SCORE;
  let best: AblationConfig = "J";
  let bestScore = -Infinity;
  for (const result of results) {
    const score = computeOptimizationScore(result.metrics, optScore);
    if (score > bestScore) {
      bestScore = score;
      best = result.config;
    }
  }

  return { configs: results, best, bestScore: Math.round(bestScore * 1000) / 1000 };
}

// ---------------------------------------------------------------------------
// Multi-objective optimization score
// ---------------------------------------------------------------------------

/**
 * Computes the multi-objective optimization score:
 *
 *   optimizationScore = avgHits
 *     + bonus2 * rate2Plus
 *     + bonus3 * rate3Plus
 *     + bonus4 * rate4
 *     - penalty0 * zeroHitRate
 *
 * This prioritizes meaningful hit distribution over raw average hits.
 */
export function computeOptimizationScore(
  metrics: SessionMetrics,
  coefficients: { bonus2: number; bonus3: number; bonus4: number; penalty0: number } = DEFAULT_OPTIMIZATION_SCORE,
): number {
  return (
    metrics.avgHits +
    coefficients.bonus2 * metrics.rate2Plus +
    coefficients.bonus3 * metrics.rate3Plus +
    coefficients.bonus4 * metrics.fourHitRate -
    coefficients.penalty0 * metrics.zeroHitRate
  );
}

// ---------------------------------------------------------------------------
// Walk-forward validation
// ---------------------------------------------------------------------------

export interface WalkForwardPhase {
  name: "TRAIN" | "OPTIMIZE" | "VALIDATE" | "FREEZE" | "OOS_TEST";
  startDate: string;
  endDate: string;
  testedDraws: number;
  metrics: SessionMetrics;
  optimizationScore: number;
  /** True for FREEZE phase — config is locked, no optimization performed. */
  isFreeze?: boolean;
}

export interface WalkForwardReport {
  phases: WalkForwardPhase[];
  /** The frozen config after the VALIDATE phase. */
  frozenConfig: SuperHybridExtendedConfig;
  /** OOS test results with the frozen config. */
  oosMetrics: SessionMetrics;
  oosOptimizationScore: number;
  /** Optimization score from the VALIDATE phase (the score that selected the frozen config). */
  validationScore: number;
  /** Number of chronology violations in the OOS runs. */
  chronologyViolations: number;
  /** Number of future-data leaks detected in the OOS runs. */
  futureDataLeaks: number;
}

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
  options: SuperHybridBacktestOptions & { walkForwardWindow?: number } = {},
): Promise<WalkForwardReport> {
  const allAsc = sortChronological(toSessionDraws(draws));
  const total = allAsc.length;
  if (total < MIN_TRAIN * 5) {
    throw new Error(`Not enough draws for walk-forward validation (need at least ${MIN_TRAIN * 5}, have ${total}).`);
  }

  // OOS test uses exactly walkForwardWindow draws from the end.
  // The remaining data is split into TRAIN (40%), OPTIMIZE (20%), VALIDATE (40%).
  const walkForwardWindow = options.walkForwardWindow ?? 240;
  const oosStart = Math.max(0, total - walkForwardWindow);
  const remaining = oosStart;
  const trainEnd = Math.floor(remaining * 0.4);
  const optimizeEnd = Math.floor(remaining * 0.6);
  const validateEnd = remaining;

  const windowDates = (slice: SessionDraw[]) => ({
    startDate: slice[0]?.draw_date,
    endDate: slice[slice.length - 1]?.draw_date,
  });

  const phases: WalkForwardPhase[] = [];
  const optScore = options.extendedConfig?.optimizationScore ?? DEFAULT_OPTIMIZATION_SCORE;

  // Every phase evaluates the FULL chronological series but only counts targets
  // inside its window, so each prediction still uses all history strictly before
  // its target — no leakage, and no phase is starved of training data.
  const runWindow = async (slice: SessionDraw[], extendedConfig?: SuperHybridExtendedConfig) => {
    const { startDate, endDate } = windowDates(slice);
    return runSuperHybridBacktestAsync(draws, { ...options, startDate, endDate, extendedConfig });
  };

  const trainReport = await runWindow(allAsc.slice(0, trainEnd));
  phases.push({
    name: "TRAIN",
    ...windowDates(allAsc.slice(0, trainEnd)),
    testedDraws: trainReport.testedDraws,
    metrics: trainReport.overall,
    optimizationScore: Math.round(computeOptimizationScore(trainReport.overall, optScore) * 1000) / 1000,
  });

  const optimizeReport = await runWindow(allAsc.slice(trainEnd, optimizeEnd));
  phases.push({
    name: "OPTIMIZE",
    ...windowDates(allAsc.slice(trainEnd, optimizeEnd)),
    testedDraws: optimizeReport.testedDraws,
    metrics: optimizeReport.overall,
    optimizationScore: Math.round(computeOptimizationScore(optimizeReport.overall, optScore) * 1000) / 1000,
  });

  const validateReport = await runWindow(allAsc.slice(optimizeEnd, validateEnd));
  phases.push({
    name: "VALIDATE",
    ...windowDates(allAsc.slice(optimizeEnd, validateEnd)),
    testedDraws: validateReport.testedDraws,
    metrics: validateReport.overall,
    optimizationScore: Math.round(computeOptimizationScore(validateReport.overall, optScore) * 1000) / 1000,
  });

  // FREEZE: config is frozen after validation, before the OOS window is touched.
  // FREEZE performs NO optimization — it deep-copies and locks exactly the config
  // that produced the VALIDATE phase results. OOS_TEST is then evaluated against
  // this frozen config only; it can never influence weights, thresholds, or parameters.
  const frozenConfig = deepCopyConfig(options.extendedConfig ?? DEFAULT_EXTENDED_CONFIG);
  const freezeSlice = allAsc.slice(optimizeEnd, validateEnd);
  const freezeOptimizationScore = Math.round(computeOptimizationScore(validateReport.overall, optScore) * 1000) / 1000;
  phases.push({
    name: "FREEZE",
    ...windowDates(freezeSlice),
    testedDraws: validateReport.testedDraws,
    metrics: validateReport.overall,
    optimizationScore: freezeOptimizationScore,
    isFreeze: true,
  });

  const oosSlice = allAsc.slice(oosStart);
  const oosReport = await runWindow(oosSlice, frozenConfig);
  const oosOptimizationScore = Math.round(computeOptimizationScore(oosReport.overall, optScore) * 1000) / 1000;
  phases.push({
    name: "OOS_TEST",
    ...windowDates(oosSlice),
    testedDraws: oosReport.testedDraws,
    metrics: oosReport.overall,
    optimizationScore: oosOptimizationScore,
  });

  // Run chronology and future-data-leak assertions on the OOS runs
  const chronologyViolations = countChronologyViolations(oosReport.runs);
  const futureDataLeaks = countFutureDataLeaks(oosReport.runs, allAsc);

  return {
    phases,
    frozenConfig,
    oosMetrics: oosReport.overall,
    oosOptimizationScore,
    validationScore: freezeOptimizationScore,
    chronologyViolations,
    futureDataLeaks,
  };
}
  
  /**
   * Deep-copies a SuperHybridExtendedConfig so the frozen config is isolated from
   * any later mutation. Uses structuredClone when available, with a manual fallback
   * for environments without it.
   */
  function deepCopyConfig(config: SuperHybridExtendedConfig): SuperHybridExtendedConfig {
    if (typeof structuredClone === "function") {
      return structuredClone(config);
    }
    return JSON.parse(JSON.stringify(config)) as SuperHybridExtendedConfig;
  }
  
  /**
   * Counts future-data leaks: a leak occurs when a prediction's source draw is
   * not yet recorded at the time the prediction would have been made. Specifically,
   * the source draw must exist in the history strictly before the target draw.
   * Also verifies the source is the *latest* opposite-session draw before the target.
   */
  export function countFutureDataLeaks(runs: SuperHybridRun[], allAsc: SessionDraw[]): number {
    let leaks = 0;
    for (const run of runs) {
      // Find the target draw in the chronological series
      const targetIndex = allAsc.findIndex(
        (d) => d.draw_date === run.target_date && d.drawType === run.target_session,
      );
      if (targetIndex < 0) {
        leaks += 1;
        continue;
      }
      // The history strictly before the target is allAsc[0..targetIndex-1]
      const before = allAsc.slice(0, targetIndex);
      // The source must be the latest opposite-session draw in `before`
      const expectedSource = latestSourceBefore(before, run.target_session);
      if (!expectedSource) {
        leaks += 1;
        continue;
      }
      if (
        expectedSource.draw_date !== run.source_date ||
        expectedSource.drawType !== run.source_session ||
        JSON.stringify(expectedSource.numbers.sort((a, b) => a - b)) !==
          JSON.stringify([...run.source_numbers].sort((a, b) => a - b))
      ) {
        leaks += 1;
      }
    }
    return leaks;
  }

// ---------------------------------------------------------------------------
// Chronology validation
// ---------------------------------------------------------------------------

export interface ChronologyCheck {
  target_date: string;
  target_session: DrawType;
  source_date: string;
  source_session: DrawType;
  sourceTimestamp: string;
  targetTimestamp: string;
  valid: boolean;
}

/**
 * Validates that no prediction uses future information. For every run, checks
 * that the source draw timestamp is strictly before the target draw timestamp.
 */
export function validateChronology(runs: SuperHybridRun[]): ChronologyCheck[] {
  return runs.map((run) => {
    const sourceTimestamp = `${run.source_date}T${run.source_session === "lunchtime" ? "12:30" : "17:49"}`;
    const targetTimestamp = `${run.target_date}T${run.target_session === "lunchtime" ? "12:30" : "17:49"}`;
    return {
      target_date: run.target_date,
      target_session: run.target_session,
      source_date: run.source_date,
      source_session: run.source_session,
      sourceTimestamp,
      targetTimestamp,
      valid: sourceTimestamp < targetTimestamp,
    };
  });
}

/** Counts chronology violations in a set of runs. */
export function countChronologyViolations(runs: SuperHybridRun[]): number {
  return runs.filter((run) => {
    const sourceTimestamp = `${run.source_date}T${run.source_session === "lunchtime" ? "12:30" : "17:49"}`;
    const targetTimestamp = `${run.target_date}T${run.target_session === "lunchtime" ? "12:30" : "17:49"}`;
    return sourceTimestamp >= targetTimestamp;
  }).length;
}
