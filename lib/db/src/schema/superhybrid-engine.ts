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

/**
 * Same-day Lunch→Tea booster half-follow, measured on the full draw history:
 * 52.40% of Teatime boosters share their day's Lunchtime booster high/low half
 * (50.02% by chance, p≈0.002, driven by high boosters). Applied only to
 * LUNCH_TO_TEA booster picks, as a small multiplicative weight on same-half
 * candidates — the cross-day TEA→LUNCH direction shows no such effect.
 */
export const BOOSTER_HALF_SPLIT = 25; // low 1-24, high 25-49
export const BOOSTER_HALF_FOLLOW_WEIGHT = 1.05;

/** Per-component bonus added to `finalScore` in `buildCandidatePool`. */
const SUPPORT_BONUS_PER_COMPONENT = 0.02;

/** The derived 2+Bonus line picks this many of the engine's predicted mains. */
export const TWO_PLUS_BONUS_LINE_SIZE = 2;

/**
 * Exact chance of one chosen 2-number line plus its booster:
 * C(6,2) / C(49,2) × 1/47 = 15/1176 × 1/47 = 1 in 3,684.8.
 */
export const TWO_PLUS_BONUS_CHANCE = (15 / 1176) * (1 / 47);
export const TWO_PLUS_BONUS_CHANCE_ONE_IN = 1 / TWO_PLUS_BONUS_CHANCE;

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

/**
 * Applies the measured same-day half-follow bias to booster candidates.
 * Only LUNCH_TO_TEA picks are biased: candidates in the source booster's
 * high/low half get a small score multiplier, everything else is untouched.
 */
export function applyBoosterHalfFollow(
  stats: NumberStat[],
  sourceBooster: number | null | undefined,
  direction: Direction,
): NumberStat[] {
  if (direction !== "LUNCH_TO_TEA" || sourceBooster == null) return stats;
  const sourceHigh = sourceBooster >= BOOSTER_HALF_SPLIT;
  return stats.map((stat) => ({
    ...stat,
    score:
      stat.score * ((stat.n >= BOOSTER_HALF_SPLIT) === sourceHigh ? BOOSTER_HALF_FOLLOW_WEIGHT : 1),
  }));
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
    const supportBonus = supportCount * SUPPORT_BONUS_PER_COMPONENT;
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
 * Weight-independent per-target inputs: the eligible source, session-split
 * history, component vectors, and booster stats. Computing these once lets the
 * tail search evaluate many candidate weight sets through the exact same
 * prediction path without recomputing them per candidate.
 */
interface TargetContext {
  beforeLength: number;
  targetType: DrawType;
  targetDate: string;
  source: SessionDraw;
  targetDraws: SessionDraw[];
  sourceDraws: SessionDraw[];
  components: SuperHybridComponents;
  bonusStats: NumberStat[];
}

function prepareTargetContext(opts: {
  before: SessionDraw[];
  targetType: DrawType;
  targetDate?: string;
}): TargetContext | null {
  const { before, targetType } = opts;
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
  const bonusStats = scoreNumbers(targetDraws, "bonus_numbers", DEFAULT_WEIGHTS);

  return {
    beforeLength: before.length,
    targetType,
    targetDate,
    source,
    targetDraws,
    sourceDraws,
    components,
    bonusStats,
  };
}

function predictFromContext(
  ctx: TargetContext,
  weights: SuperHybridWeights,
  extendedConfig?: SuperHybridExtendedConfig,
  coverage?: { excluded: Set<number>; lineIndex: number; usedBoosters?: Set<number> },
): SuperHybridPrediction | null {
  const { targetType, targetDate, source, targetDraws, components, bonusStats } = ctx;
  const sourceType = source.drawType;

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
  if (extendedConfig && !coverage) {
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
      if (coverage?.excluded.has(n)) continue;
      poolStats.push({ n, count: 0, lastSeen: null, score: combined[n] });
    }
    if (poolStats.length < MAIN_COUNT) return null;
    const rand = mulberry32(
      seedFrom(
        [
          SUPERHYBRID_VERSION,
          targetType,
          targetDate,
          source.draw_date,
          source.draw_time,
          source.numbers.join("-"),
          ctx.beforeLength,
          SUPERHYBRID_WEIGHT_ORDER.map((key) => effectiveWeights[key]).join(","),
          ...(coverage && coverage.lineIndex > 0 ? [String(coverage.lineIndex)] : []),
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

  // Booster selection: the real booster is drawn from the 43 balls left after
  // the 6 mains, so it can never equal a main number — exclude our mains too.
  const rand = mulberry32(
    seedFrom(
      [
        SUPERHYBRID_VERSION,
        targetType,
        targetDate,
        source.draw_date,
        source.draw_time,
        source.numbers.join("-"),
        ctx.beforeLength,
        SUPERHYBRID_WEIGHT_ORDER.map((key) => effectiveWeights[key]).join(","),
        ...(coverage && coverage.lineIndex > 0 ? [String(coverage.lineIndex)] : []),
      ].join("|"),
    ),
  );
  const boosterCandidates = bonusStats.filter(
    (stat) => !numbers.includes(stat.n) && !coverage?.usedBoosters?.has(stat.n),
  );
  const boosterPool = applyBoosterHalfFollow(
    boosterCandidates,
    source.bonus_numbers[0],
    direction,
  );
  const [booster] = weightedSample(boosterPool, BONUS_COUNT, rand, SUPERHYBRID_SHARPEN);

  // Compute contributions and support
  const maxScore = Math.max(...pool.map((c) => c.finalScore)) || 1;
  const avgScore =
    numbers.reduce((acc, n) => acc + (pool.find((c) => c.n === n)?.finalScore ?? 0), 0) / numbers.length;
  const contributions = {} as SuperHybridWeights;
  for (const key of SUPERHYBRID_WEIGHT_ORDER) {
    if (key === "pattern") {
      contributions.pattern = effectiveWeights.pattern;
      continue;
    }
    const avg = numbers.reduce((acc, n) => acc + components[key][n], 0) / numbers.length;
    const strength = key === "flipFlop" ? (enableFlipFlop ? flipFlopStrength : 0) : 1;
    contributions[key] = Math.round(effectiveWeights[key] * avg * strength * 1000) / 1000;
  }

  const support = numbers.map((n) => {
    const candidate = pool.find((c) => c.n === n)!;
    return { n, componentSupportCount: candidate.componentSupportCount, finalScore: candidate.finalScore };
  });

  return {
    target_type: targetType,
    target_date: targetDate,
    numbers,
    bonus_numbers: [booster ?? boosterPool[0]?.n ?? 1],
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
  const ctx = prepareTargetContext({
    before: opts.before,
    targetType: opts.targetType,
    targetDate: opts.targetDate,
  });
  if (!ctx) return null;
  return predictFromContext(ctx, opts.weights ?? DEFAULT_SUPERHYBRID_WEIGHTS, opts.extendedConfig);
}

/**
 * Strategy 2 live call: the ensemble. Every candidate weight set scores the
 * same component vectors; `combineComponents` and `scoreNumbers` are linear in
 * their weights, so the per-number ensemble score is exactly the mean of every
 * variant's per-number score. This runs through the identical prediction path
 * with those averaged weights — same 4+1 output, same deterministic seeds.
 */
export function buildSuperHybridEnsemblePrediction(opts: BuildSuperHybridOptions): SuperHybridPrediction | null {
  return buildSuperHybridPrediction({ ...opts, weights: ensembleAverageWeights() });
}

/**
 * Coverage mode: N lines for one target, each line's numbers excluded from the
 * next so the lines are disjoint and spread across the pool. Every line has
 * the same per-line odds; more distinct lines is the only honest way to raise
 * the chance of at least one 3+ or 4-hit on a draw.
 */
export function buildSuperHybridCoveragePrediction(
  opts: BuildSuperHybridOptions & { lines: number },
): SuperHybridPrediction[] {
  const ctx = prepareTargetContext({
    before: opts.before,
    targetType: opts.targetType,
    targetDate: opts.targetDate,
  });
  if (!ctx) return [];
  const weights = opts.weights ?? DEFAULT_SUPERHYBRID_WEIGHTS;
  const excluded = new Set<number>();
  const usedBoosters = new Set<number>();
  const predictions: SuperHybridPrediction[] = [];
  const maxLines = Math.max(0, Math.floor(opts.lines));
  for (let lineIndex = 0; lineIndex < maxLines; lineIndex += 1) {
    const prediction = predictFromContext(ctx, weights, undefined, { excluded, lineIndex, usedBoosters });
    if (!prediction) break;
    for (const n of prediction.numbers) excluded.add(n);
    usedBoosters.add(prediction.bonus_numbers[0]);
    predictions.push(prediction);
  }
  return predictions;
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
  /** Count of strict 2+Bonus hits on the derived top-2 line (both mains + exact booster). */
  twoPlusBonusHits: number;
  /** Strict 2+Bonus hit rate on the derived line (6-decimal precision). */
  twoPlusBonusHitRate: number;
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
  /** Derived 2+Bonus line (top 2 scored mains + booster) and its strict result. */
  twoPlusBonus?: TwoPlusBonusResult | null;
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
  /** Score with the Strategy 2 ensemble (mean of all variant weights) instead of `weights`. */
  ensemble?: boolean;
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
  const booster =
    [...bonusStats]
      .filter((s) => !main.includes(s.n))
      .sort((a, b) => (b.count === a.count ? a.n - b.n : b.count - a.count))[0]?.n ?? 1;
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
  const booster = pool[Math.floor(rand() * pool.length)] ?? 1;
  return { main: main.sort((a, b) => a - b), booster };
}

/** True when a predicted number matches any of the draw's 7 balls (6 main + booster). */
export function isDrawnHit(number: number, actualMain: number[], actualBooster: number | null | undefined): boolean {
  return actualMain.includes(number) || (actualBooster != null && number === actualBooster);
}

/**
 * Hits include the draw's booster ball: a predicted number counts when it
 * matches any of the 6 main numbers or the booster ball, even when none of the
 * other numbers hit.
 */
export function countMainHits(predictedMain: number[], actualMain: number[], actualBooster: number | null | undefined): number {
  return predictedMain.filter((n) => isDrawnHit(n, actualMain, actualBooster)).length;
}

export interface TwoPlusBonusLine {
  /** The two engine-scored main numbers, highest base score first. */
  main: number[];
  booster: number;
}

export interface TwoPlusBonusResult extends TwoPlusBonusLine {
  /** How many of the chosen 2 mains appear among the draw's 6 main numbers. */
  mainHits: number;
  /** True only when the booster equals the draw's exact booster ball. */
  boosterExact: boolean;
  /** Strict 2+Bonus hit: both chosen mains in the 6 mains AND exact booster. */
  hit: boolean;
}

/**
 * Derives the transparent 2+Bonus line from an existing 4+1 prediction: the
 * two predicted mains with the highest engine base score (`finalScore` minus
 * the component-support bonus, i.e. the weighted component score) plus the
 * prediction's own booster. Returns null when support is unavailable.
 */
export function deriveTwoPlusBonusLine(
  numbers: number[],
  support: ReadonlyArray<{ n: number; componentSupportCount?: number; finalScore: number }> | null | undefined,
  booster: number,
): TwoPlusBonusLine | null {
  const predicted = Array.from(new Set(numbers));
  if (predicted.length < TWO_PLUS_BONUS_LINE_SIZE || !Number.isFinite(booster) || !Array.isArray(support)) {
    return null;
  }
  const scored: { n: number; baseScore: number; supportCount: number }[] = [];
  for (const entry of support) {
    if (!entry || !predicted.includes(entry.n) || !Number.isFinite(entry.finalScore)) continue;
    const supportCount =
      typeof entry.componentSupportCount === "number" && Number.isFinite(entry.componentSupportCount)
        ? entry.componentSupportCount
        : 0;
    scored.push({
      n: entry.n,
      baseScore: entry.finalScore - supportCount * SUPPORT_BONUS_PER_COMPONENT,
      supportCount,
    });
  }
  if (scored.length < TWO_PLUS_BONUS_LINE_SIZE) return null;
  scored.sort((a, b) => b.baseScore - a.baseScore || b.supportCount - a.supportCount || a.n - b.n);
  return { main: [scored[0].n, scored[1].n], booster };
}

/** Strict settlement for a 2+Bonus line against a draw's 6 mains + booster. */
export function scoreTwoPlusBonusLine(
  line: TwoPlusBonusLine,
  actualMain: number[],
  actualBooster: number | null | undefined,
): TwoPlusBonusResult {
  const actualSet = new Set(actualMain);
  const mainHits = line.main.filter((n) => actualSet.has(n)).length;
  const boosterExact = actualBooster != null && line.booster === actualBooster;
  return {
    ...line,
    mainHits,
    boosterExact,
    hit: line.main.length === TWO_PLUS_BONUS_LINE_SIZE && mainHits === TWO_PLUS_BONUS_LINE_SIZE && boosterExact,
  };
}

function metricsFrom(
  runs: SuperHybridRun[],
  pick: (run: SuperHybridRun) => { hits: number; booster: boolean; randomHits: number; randomBooster: boolean; frequencyHits: number; frequencyBooster: boolean },
): SessionMetrics {
  // Hits include the booster: every predicted pick (4 main + booster) counts
  // when it matches any of the 7 drawn balls (6 main + booster), even if only
  // the booster hits. Distribution spans 0..5.
  const distribution = new Array<number>(MAIN_COUNT + 2).fill(0);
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
  let twoPlusBonusHits = 0;

  for (const run of runs) {
    const value = pick(run);
    const totalHits = value.hits + (value.booster ? 1 : 0);
    distribution[Math.min(totalHits, MAIN_COUNT + 1)] += 1;
    hits += totalHits;
    if (run.twoPlusBonus?.hit) twoPlusBonusHits += 1;
    if (totalHits > best) best = totalHits;
    if (totalHits >= 4) four += 1;
    if (totalHits >= 2) twoPlus += 1;
    if (totalHits >= 3) threePlus += 1;
    if (totalHits === 0) zeroHits += 1;
    if (value.booster) booster += 1;
    randomHits += value.randomHits + (value.randomBooster ? 1 : 0);
    if (value.randomBooster) randomBooster += 1;
    frequencyHits += value.frequencyHits + (value.frequencyBooster ? 1 : 0);
    if (value.frequencyBooster) frequencyBooster += 1;
  }

  const count = runs.length;
  const avgHits = count ? hits / count : 0;
  const randomAvg = count ? randomHits / count : 0;
  const frequencyAvg = count ? frequencyHits / count : 0;
  const round = (value: number) => Math.round(value * 1000) / 1000;
  const roundRate = (value: number) => Math.round(value * 1_000_000) / 1_000_000;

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
    twoPlusBonusHits,
    twoPlusBonusHitRate: count ? roundRate(twoPlusBonusHits / count) : 0,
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

  const actualSet = new Set([...target.numbers, target.bonus_numbers[0]]);
  const actualBooster = target.bonus_numbers[0];
  const random = randomLine(target.draw_date, target.drawType);
  const frequency = frequencyLine(before.filter((draw) => draw.drawType === target.drawType));
  const twoPlusBonusLine = deriveTwoPlusBonusLine(
    prediction.numbers,
    prediction.support,
    prediction.bonus_numbers[0],
  );
  const twoPlusBonus = twoPlusBonusLine
    ? scoreTwoPlusBonusLine(twoPlusBonusLine, target.numbers, actualBooster)
    : null;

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
    mainHits: countMainHits(prediction.numbers, target.numbers, actualBooster),
    boosterHit: isDrawnHit(prediction.bonus_numbers[0], target.numbers, actualBooster),
    confidence: prediction.confidence,
    contributions: prediction.contributions,
    randomHits: random.main.filter((n) => actualSet.has(n)).length,
    frequencyHits: frequency.main.filter((n) => actualSet.has(n)).length,
    randomBoosterHit: actualSet.has(random.booster),
    frequencyBoosterHit: actualSet.has(frequency.booster),
    support: prediction.support,
    twoPlusBonus,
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
  const weights = options.ensemble
    ? ensembleAverageWeights()
    : options.weights ?? DEFAULT_SUPERHYBRID_WEIGHTS;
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
  const weights = options.ensemble
    ? ensembleAverageWeights()
    : options.weights ?? DEFAULT_SUPERHYBRID_WEIGHTS;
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
// 4-hit tail weight search
// ---------------------------------------------------------------------------

export interface TailSearchMetrics {
  testedDraws: number;
  avgHits: number;
  bestHits: number;
  fourHitCount: number;
  threePlusHitCount: number;
  fourHitRate: number;
  rate2Plus: number;
  rate3Plus: number;
  zeroHitRate: number;
  boosterRate: number;
  hitDistribution: { hits: number; lines: number; pct: number }[];
}

export interface TailSearchCandidate {
  id: string;
  label: string;
  weights: SuperHybridWeights;
  /** "weighted": deterministic weighted sampling (live default path); "diversified": candidate pool + diversified selection. */
  selection: "weighted" | "diversified";
}

export interface TailSearchCandidateResult extends TailSearchCandidate {
  rank: number;
  isBest: boolean;
  isDefault: boolean;
  search: TailSearchMetrics;
  oos: TailSearchMetrics;
}

export interface TailSearchReport {
  strategy: typeof SUPERHYBRID_STRATEGY;
  version: string;
  generatedAt: string;
  objective: string;
  windows: {
    search: { startDate: string | null; endDate: string | null; testedDraws: number };
    oos: { startDate: string | null; endDate: string | null; testedDraws: number };
  };
  candidates: TailSearchCandidateResult[];
  bestId: string;
  defaultId: string;
  warning: string;
}

export interface TailSearchOptions {
  searchWindow?: number;
  oosWindow?: number;
  /** Candidate[0] is treated as the default/live baseline. */
  candidates?: TailSearchCandidate[];
}

export const TAIL_SEARCH_DEFAULT_WINDOW = 480;
export const TAIL_SEARCH_DEFAULT_OOS = 240;

function tailWeights(
  existingModel: number,
  crossSession: number,
  frequency: number,
  recency: number,
  gap: number,
  pair: number,
  flipFlop: number,
  pattern: number,
): SuperHybridWeights {
  return { existingModel, crossSession, frequency, recency, gap, pair, flipFlop, pattern };
}

/**
 * Candidate weight/selection variants for the 4-hit tail search. The first
 * entry is the current live default; the rest are targeted emphases including
 * repeat ("déjà-vu") heavy variants and diversified-selection variants.
 */
export const TAIL_SEARCH_CANDIDATES: TailSearchCandidate[] = [
  { id: "live-default", label: "Live default (weighted sample)", weights: { ...DEFAULT_SUPERHYBRID_WEIGHTS }, selection: "weighted" },
  { id: "default-diversified", label: "Live default (diversified selection)", weights: { ...DEFAULT_SUPERHYBRID_WEIGHTS }, selection: "diversified" },
  { id: "dejavu-flipflop", label: "Déjà-vu repeat (flip-flop heavy)", weights: tailWeights(0.15, 0.15, 0.05, 0.05, 0, 0.05, 0.55, 0), selection: "weighted" },
  { id: "dejavu-flipflop-diversified", label: "Déjà-vu repeat (diversified)", weights: tailWeights(0.15, 0.15, 0.05, 0.05, 0, 0.05, 0.55, 0), selection: "diversified" },
  { id: "cross-heavy", label: "Cross-session heavy", weights: tailWeights(0.15, 0.45, 0.05, 0.1, 0, 0.05, 0.2, 0), selection: "weighted" },
  { id: "cross-heavy-diversified", label: "Cross-session heavy (diversified)", weights: tailWeights(0.15, 0.45, 0.05, 0.1, 0, 0.05, 0.2, 0), selection: "diversified" },
  { id: "frequency-hot", label: "Hot numbers (frequency heavy)", weights: tailWeights(0.25, 0.1, 0.4, 0.05, 0, 0.05, 0.15, 0), selection: "weighted" },
  { id: "frequency-hot-diversified", label: "Hot numbers (diversified)", weights: tailWeights(0.25, 0.1, 0.4, 0.05, 0, 0.05, 0.15, 0), selection: "diversified" },
  { id: "gap-overdue", label: "Overdue numbers (gap heavy)", weights: tailWeights(0.25, 0.1, 0.05, 0, 0.35, 0.05, 0.2, 0), selection: "weighted" },
  { id: "pair-heavy", label: "Pair / co-occurrence heavy", weights: tailWeights(0.25, 0.1, 0.05, 0.05, 0, 0.35, 0.2, 0), selection: "weighted" },
  { id: "recency-streak", label: "Recency streak", weights: tailWeights(0.2, 0.15, 0.05, 0.4, 0, 0, 0.2, 0), selection: "weighted" },
  { id: "pattern-balanced", label: "Balanced + sum-range pattern", weights: tailWeights(0.25, 0.15, 0.15, 0.05, 0, 0, 0.25, 0.15), selection: "weighted" },
  { id: "equal-diversified", label: "Equal weights (diversified)", weights: tailWeights(0.143, 0.143, 0.143, 0.143, 0.143, 0.143, 0.143, 0), selection: "diversified" },
];

/**
 * Mean of the candidate weight sets — the Strategy 2 ensemble scoring.
 * `combineComponents` is linear in its weights, so averaging the weights is
 * mathematically identical to averaging every variant's per-number score.
 * Duplicate sets (weighted/diversified pairs share weights) count once.
 */
export function ensembleAverageWeights(
  candidates: readonly { weights: SuperHybridWeights }[] = TAIL_SEARCH_CANDIDATES,
): SuperHybridWeights {
  const seen = new Set<string>();
  const members: SuperHybridWeights[] = [];
  for (const candidate of candidates) {
    const key = SUPERHYBRID_WEIGHT_ORDER.map((k) => candidate.weights[k].toFixed(6)).join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    members.push(candidate.weights);
  }
  const average = { ...DEFAULT_SUPERHYBRID_WEIGHTS };
  for (const key of SUPERHYBRID_WEIGHT_ORDER) {
    average[key] = members.reduce((acc, weights) => acc + weights[key], 0) / Math.max(1, members.length);
  }
  return average;
}

/** The Strategy 2 candidate: every variant's scoring, averaged. */
export const ENSEMBLE_CANDIDATE_ID = "ensemble";
export const ENSEMBLE_LABEL = "Ensemble (Strategy 2)";

function tailExtendedConfig(candidate: TailSearchCandidate): SuperHybridExtendedConfig | undefined {
  if (candidate.selection !== "diversified") return undefined;
  return {
    weights: candidate.weights,
    directionWeights: {
      LUNCH_TO_TEA: candidate.weights,
      TEA_TO_LUNCH: candidate.weights,
    },
    flipFlopStrength: 1.0,
    enableFlipFlop: true,
    optimizationScore: { ...DEFAULT_OPTIMIZATION_SCORE },
  };
}

interface TailAcc {
  tested: number;
  hitsSum: number;
  best: number;
  four: number;
  threePlus: number;
  twoPlus: number;
  zero: number;
  booster: number;
  distribution: number[];
}

function newTailAcc(): TailAcc {
  return {
    tested: 0,
    hitsSum: 0,
    best: 0,
    four: 0,
    threePlus: 0,
    twoPlus: 0,
    zero: 0,
    booster: 0,
    distribution: new Array<number>(MAIN_COUNT + 2).fill(0),
  };
}

function recordTail(acc: TailAcc, hits: number, boosterHit: boolean): void {
  const totalHits = hits + (boosterHit ? 1 : 0);
  acc.tested += 1;
  acc.hitsSum += totalHits;
  if (totalHits > acc.best) acc.best = totalHits;
  if (totalHits >= 4) acc.four += 1;
  if (totalHits >= 3) acc.threePlus += 1;
  if (totalHits >= 2) acc.twoPlus += 1;
  if (totalHits === 0) acc.zero += 1;
  if (boosterHit) acc.booster += 1;
  acc.distribution[Math.min(totalHits, MAIN_COUNT + 1)] += 1;
}

function finalizeTail(acc: TailAcc): TailSearchMetrics {
  const n = acc.tested;
  const round = (value: number) => Math.round(value * 1000) / 1000;
  return {
    testedDraws: n,
    avgHits: n ? round(acc.hitsSum / n) : 0,
    bestHits: acc.best,
    fourHitCount: acc.four,
    threePlusHitCount: acc.threePlus,
    fourHitRate: n ? round(acc.four / n) : 0,
    rate2Plus: n ? round(acc.twoPlus / n) : 0,
    rate3Plus: n ? round(acc.threePlus / n) : 0,
    zeroHitRate: n ? round(acc.zero / n) : 0,
    boosterRate: n ? round(acc.booster / n) : 0,
    hitDistribution: acc.distribution.map((lines, hits) => ({
      hits,
      lines,
      pct: n ? round((lines / n) * 100) : 0,
    })),
  };
}

/** Tail-lock ordering: 4-hits first, then 3+ hits, then average hits. */
function betterTail(a: TailAcc, b: TailAcc): boolean {
  if (a.four !== b.four) return a.four > b.four;
  if (a.threePlus !== b.threePlus) return a.threePlus > b.threePlus;
  const avgA = a.tested ? a.hitsSum / a.tested : 0;
  const avgB = b.tested ? b.hitsSum / b.tested : 0;
  return avgA > avgB;
}

/**
 * 4-hit tail weight search.
 *
 * Splits the most recent draws into two consecutive windows:
 *   SEARCH — earlier window; every candidate is evaluated walk-forward and
 *            ranked by the tail-lock objective (4-hit count, then 3+ hit
 *            count, then average hits);
 *   OOS    — later, untouched window; the same candidates are reported there.
 *
 * Every prediction uses only draws strictly before its target (same
 * `prepareTargetContext` + `predictFromContext` path as the live engine).
 * The report is diagnostic only — it never writes weights or predictions.
 */
export async function runTailWeightSearch(
  draws: Uk49sDraw[],
  options: TailSearchOptions = {},
): Promise<TailSearchReport> {
  const baseCandidates = options.candidates ?? TAIL_SEARCH_CANDIDATES;
  // The ensemble (Strategy 2) is evaluated on the exact same windows so the
  // report always contains the live call's own candidate.
  const candidates = [
    ...baseCandidates,
    {
      id: ENSEMBLE_CANDIDATE_ID,
      label: ENSEMBLE_LABEL,
      weights: ensembleAverageWeights(baseCandidates),
      selection: "weighted" as const,
    },
  ];
  const allAsc = sortChronological(toSessionDraws(draws));
  const searchWindow = Math.max(1, Math.floor(options.searchWindow ?? TAIL_SEARCH_DEFAULT_WINDOW));
  const oosWindow = Math.max(1, Math.floor(options.oosWindow ?? TAIL_SEARCH_DEFAULT_OOS));
  const oosStart = Math.max(MIN_TRAIN + 1, allAsc.length - oosWindow);
  const searchStart = Math.max(MIN_TRAIN + 1, oosStart - searchWindow);

  const searchAcc = candidates.map(() => newTailAcc());
  const oosAcc = candidates.map(() => newTailAcc());
  const windows: TailSearchReport["windows"] = {
    search: { startDate: null, endDate: null, testedDraws: 0 },
    oos: { startDate: null, endDate: null, testedDraws: 0 },
  };

  for (let i = searchStart; i < allAsc.length; i += 1) {
    const previous = allAsc[i - 1];
    const target = allAsc[i];
    if (!previous || previous.drawType === target.drawType) continue;
    const phase = i < oosStart ? "search" : "oos";
    const before = allAsc.slice(0, i);
    if (before.length < MIN_TRAIN) continue;

    const ctx = prepareTargetContext({ before, targetType: target.drawType, targetDate: target.draw_date });
    if (!ctx) continue;

    const meta = windows[phase];
    if (!meta.startDate) meta.startDate = target.draw_date;
    meta.endDate = target.draw_date;
    meta.testedDraws += 1;

    const actualBooster = target.bonus_numbers[0];
    const accs = phase === "search" ? searchAcc : oosAcc;

    for (let ci = 0; ci < candidates.length; ci += 1) {
      const candidate = candidates[ci];
      const prediction = predictFromContext(ctx, candidate.weights, tailExtendedConfig(candidate));
      if (!prediction) continue;
      const hits = countMainHits(prediction.numbers, target.numbers, actualBooster);
      recordTail(accs[ci], hits, isDrawnHit(prediction.bonus_numbers[0], target.numbers, actualBooster));
    }

    await yieldToEventLoop();
  }

  const searchMetrics = searchAcc.map(finalizeTail);
  const oosMetrics = oosAcc.map(finalizeTail);
  const order = candidates
    .map((_, index) => index)
    .sort((a, b) => {
      if (betterTail(searchAcc[a], searchAcc[b])) return -1;
      if (betterTail(searchAcc[b], searchAcc[a])) return 1;
      return 0;
    });

  const results: TailSearchCandidateResult[] = order.map((candidateIndex, position) => ({
    ...candidates[candidateIndex],
    rank: position + 1,
    isBest: position === 0,
    // Which candidate is the live call depends on the live config, which the
    // engine cannot see; the service layer marks isDefault on the candidate
    // whose weights and selection match the live config.
    isDefault: false,
    search: searchMetrics[candidateIndex],
    oos: oosMetrics[candidateIndex],
  }));

  return {
    strategy: SUPERHYBRID_STRATEGY,
    version: SUPERHYBRID_VERSION,
    generatedAt: new Date().toISOString(),
    objective:
      "Rank candidates by 4+ total-hit count (including the booster), then 3+ hit count, then average total hits on the SEARCH window only; report the same candidates untouched on the later OOS window.",
    windows,
    candidates: results,
    bestId: results[0]?.id ?? "",
    defaultId: candidates.find((c) => c.id === ENSEMBLE_CANDIDATE_ID)?.id ?? candidates[0]?.id ?? "",
    warning:
      "Lottery draws are random: hits include the booster (every predicted pick — 4 main + booster — counts when it matches any of the 7 drawn balls), so a fixed 5-pick line has roughly a 1 in 1,279 chance of 4+ hits (4 main numbers alone is 1 in 14,125) and no weighting changes that. Across a few hundred draws the expected number of 4+ hits is near zero, so the search ranking is mostly noise — judge candidates by the held-out OOS window, and expect chance level. Nothing here changes the active model.",
  };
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
  strategy: typeof SUPERHYBRID_STRATEGY;
  version: string;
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
  /** Session breakdown of the OOS runs. */
  bySession: Record<DrawType, SessionMetrics>;
  /** OOS runs used for diagnostics. */
  runs: SuperHybridRun[];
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
    strategy: SUPERHYBRID_STRATEGY,
    version: SUPERHYBRID_VERSION,
    phases,
    frozenConfig,
    oosMetrics: oosReport.overall,
    oosOptimizationScore,
    validationScore: freezeOptimizationScore,
    chronologyViolations,
    futureDataLeaks,
    bySession: oosReport.bySession,
    runs: oosReport.runs,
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
