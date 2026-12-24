/**
 * Pure decision logic for the Strategy 2 auto-drought switch. No database or
 * engine imports so the rules can be unit-tested directly.
 *
 * The trigger: when the live call for a session has produced zero total hits
 * (mains + booster) on each of its last DROUGHT_ZERO_RUN recorded results, the
 * live line has gone cold. By chance alone a line misses all 7 balls with
 * p ≈ C(42,5)/C(49,5) ≈ 0.446, so a 6-zero streak happens roughly once every
 * ~128 streaks — rare enough to act on, but it is still a random event and the
 * switch itself is never claimed as an edge.
 */

/** Consecutive zero-hit live results required before the auto-switch fires. */
export const DROUGHT_ZERO_RUN = 6;

/** Chance that one fixed 4+1 line hits none of the draw's 7 balls. */
export const ZERO_HIT_CHANCE = 0.446;

/** Minimal candidate shape needed to pick the drought replacement. */
export interface DroughtCandidate {
  id: string;
  label: string;
  /** Held-out (OOS) window metrics from the tuning run. */
  oos: { testedDraws: number; avgHits: number };
  /** z vs the chance-level mean on the OOS window. */
  zVsChance: number;
  /** z vs the live ensemble on the same OOS draws (may be null). */
  zVsLive: number | null;
}

/**
 * True when the live results form a full zero-hit streak: exactly minRun
 * results, every one with total hits (mains + booster) equal to zero.
 * Non-numeric entries are treated as "not yet scored" and break the streak.
 */
export function isLiveDrought(totalHits: (number | null)[], minRun = DROUGHT_ZERO_RUN): boolean {
  if (totalHits.length < minRun) return false;
  const recent = totalHits.slice(0, minRun);
  return recent.every((hits) => typeof hits === "number" && hits === 0);
}

/**
 * Picks the replacement candidate when the live line is cold. Preference
 * order, so the switch is as honest as possible:
 *  1. candidates whose OOS average is statistically significant vs chance
 *     (zVsChance >= 1.96), best average first;
 *  2. otherwise the best OOS average among the rest (labelled as unproven).
 * The live candidate itself is never picked.
 */
export function pickDroughtCandidate(
  candidates: DroughtCandidate[],
  liveId = "ensemble",
): DroughtCandidate | null {
  const challengers = candidates.filter(
    (c) => c.id !== liveId && c.oos.testedDraws > 0,
  );
  if (challengers.length === 0) return null;

  const significant = challengers.filter((c) => c.zVsChance >= 1.96);
  const pool = significant.length > 0 ? significant : challengers;
  return [...pool].sort(
    (a, b) =>
      b.oos.avgHits - a.oos.avgHits || (b.zVsLive ?? -Infinity) - (a.zVsLive ?? -Infinity),
  )[0];
}
