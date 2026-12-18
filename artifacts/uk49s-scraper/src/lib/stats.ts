// Honest chance benchmarks and confidence intervals for the prediction
// dashboard. Every statistic here is derived from the raw walk-forward counts
// (tested draws, hit distribution, observed rates) — nothing is tuned.

/** Minimal metrics needed for chance comparison (both live/backtest and tail search satisfy this). Hits include the booster. */
export interface ChanceMetrics {
  testedDraws: number;
  avgHits: number;
  fourHitRate: number;
  boosterRate: number;
  rate2Plus: number;
  rate3Plus: number;
  zeroHitRate: number;
  hitDistribution: { hits: number; lines: number; pct: number }[];
}

export interface ChanceProfile {
  /** Numbers picked per line (4). */
  lineSize: number;
  /** Main numbers drawn per UK49s draw (6). */
  drawnMain: number;
  /** Pool size (49). */
  poolSize: number;
  /** Expected total hits per line under pure chance (4 main picks + 1 booster). */
  expectedAvgHits: number;
  /** Standard deviation of total hits under pure chance. */
  sdHits: number;
  /** P(exactly k total hits), k = 0..lineSize+1. */
  hitProbabilities: number[];
  zeroHitRate: number;
  rate2Plus: number;
  rate3Plus: number;
  /** P(4+ total hits). */
  fourHitRate: number;
  /** P(booster pick matches any drawn ball) = 7/49. */
  boosterHitProb: number;
}

function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  const kk = Math.min(k, n - k);
  let result = 1;
  for (let i = 1; i <= kk; i += 1) result = (result * (n - kk + i)) / i;
  return result;
}

/** Hypergeometric pmf for picking `picks` of `pool` when `drawn` are winners. */
export function hypergeometricPmf(pool: number, drawn: number, picks: number): number[] {
  const total = choose(pool, picks);
  return Array.from({ length: picks + 1 }, (_, hits) => (choose(drawn, hits) * choose(pool - drawn, picks - hits)) / total);
}

export function buildChanceProfile(lineSize = 4, drawnMain = 6, poolSize = 49): ChanceProfile {
  // Scoring: every predicted pick (the 4 main numbers and the booster) counts
  // as a hit when it matches any of the draw's 7 balls (6 main + booster),
  // even if only the booster hits. That's the overlap between 5 distinct picks
  // and 7 drawn balls: a hypergeometric distribution.
  const picks = lineSize + 1;
  const drawnAll = drawnMain + 1;
  const hitProbabilities = hypergeometricPmf(poolSize, drawnAll, picks);
  const boosterHitProb = drawnAll / poolSize;
  const mean = hitProbabilities.reduce((sum, p, hits) => sum + p * hits, 0);
  const secondMoment = hitProbabilities.reduce((sum, p, hits) => sum + p * hits * hits, 0);
  const variance = Math.max(0, secondMoment - mean * mean);
  return {
    lineSize,
    drawnMain,
    poolSize,
    expectedAvgHits: mean,
    sdHits: Math.sqrt(variance),
    hitProbabilities,
    zeroHitRate: hitProbabilities[0] ?? 0,
    rate2Plus: hitProbabilities.reduce((sum, p, hits) => (hits >= 2 ? sum + p : sum), 0),
    rate3Plus: hitProbabilities.reduce((sum, p, hits) => (hits >= 3 ? sum + p : sum), 0),
    fourHitRate: hitProbabilities.reduce((sum, p, hits) => (hits >= lineSize ? sum + p : sum), 0),
    boosterHitProb,
  };
}

/** UK49s: 4 main picks + 1 booster, 6 main numbers + 1 booster drawn from 49. */
export const CHANCE: ChanceProfile = buildChanceProfile(4, 6, 49);

/**
 * Exact chance of one chosen 2-main line plus its exact booster:
 * C(6,2) / C(49,2) × 1/47 = 15/1176 × 1/47 = 1 in 3,684.8 (~0.0271%).
 */
export const TWO_PLUS_BONUS_CHANCE = {
  probability: (15 / 1176) * (1 / 47),
  oneIn: (1176 * 47) / 15,
};

/** Formats very small rates without collapsing them to 0.0%. */
export function formatSmallRate(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(3)}%`;
}

/** Wilson score interval — robust for small counts and rates near 0 or 1. */
export function wilsonInterval(successes: number, trials: number, z = 1.96): [number, number] {
  if (trials <= 0) return [0, 1];
  const p = successes / trials;
  const z2 = z * z;
  const denom = 1 + z2 / trials;
  const center = (p + z2 / (2 * trials)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials))) / denom;
  return [Math.max(0, center - margin), Math.min(1, center + margin)];
}

/** Normal-approximation interval for a mean with known per-draw sd. */
export function meanInterval(mean: number, sd: number, trials: number, z = 1.96): [number, number] {
  if (trials <= 0) return [mean, mean];
  const margin = (z * sd) / Math.sqrt(trials);
  return [mean - margin, mean + margin];
}

export interface ChanceRateRow {
  key: string;
  label: string;
  successes: number;
  trials: number;
  observed: number;
  chance: number;
  ci95: [number, number];
}

export interface ChanceHitBucket {
  hits: number;
  lines: number;
  observed: number;
  chance: number;
  ci95: [number, number];
}

export interface ChanceComparison {
  testedDraws: number;
  avgHits: number;
  avgHitsCi95: [number, number];
  chanceAvgHits: number;
  /** 95% range for the observed average if the engine were pure chance. */
  chanceAvgHitsBand95: [number, number];
  zScore: number;
  /** True when the observed average sits inside the 95% chance band. */
  consistentWithChance: boolean;
  edgeVsChance: number;
  hits: ChanceHitBucket[];
  rates: ChanceRateRow[];
  chance: ChanceProfile;
}

/**
 * Compares a walk-forward session's metrics with the pure-chance expectation.
 * Returns null when there are no tested draws to judge.
 */
export function compareToChance(
  metrics: ChanceMetrics | null | undefined,
  chance: ChanceProfile = CHANCE,
): ChanceComparison | null {
  if (!metrics || metrics.testedDraws <= 0) return null;
  const n = metrics.testedDraws;

  const distribution = new Map<number, number>();
  for (const entry of metrics.hitDistribution ?? []) distribution.set(entry.hits, entry.lines);
  const lineCount = (predicate: (hits: number) => boolean) => {
    let total = 0;
    for (const [hits, lines] of distribution) if (predicate(hits)) total += lines;
    return total;
  };
  const linesAt = (hits: number) => distribution.get(hits) ?? 0;

  const rates: ChanceRateRow[] = [
    {
      key: 'rate2Plus',
      label: '2+ hits (incl. booster)',
      successes: lineCount((h) => h >= 2),
      trials: n,
      observed: metrics.rate2Plus,
      chance: chance.rate2Plus,
      ci95: wilsonInterval(lineCount((h) => h >= 2), n),
    },
    {
      key: 'rate3Plus',
      label: '3+ hits (incl. booster)',
      successes: lineCount((h) => h >= 3),
      trials: n,
      observed: metrics.rate3Plus,
      chance: chance.rate3Plus,
      ci95: wilsonInterval(lineCount((h) => h >= 3), n),
    },
    {
      key: 'fourHitRate',
      label: '4+ hits (incl. booster)',
      successes: lineCount((h) => h >= 4),
      trials: n,
      observed: metrics.fourHitRate,
      chance: chance.fourHitRate,
      ci95: wilsonInterval(lineCount((h) => h >= 4), n),
    },
    {
      key: 'zeroHitRate',
      label: 'Zero hits',
      successes: lineCount((h) => h === 0),
      trials: n,
      observed: metrics.zeroHitRate,
      chance: chance.zeroHitRate,
      ci95: wilsonInterval(lineCount((h) => h === 0), n),
    },
  ];

  const boosterSuccesses = Math.round(metrics.boosterRate * n);
  rates.push({
    key: 'boosterRate',
    label: 'Booster hit',
    successes: boosterSuccesses,
    trials: n,
    observed: metrics.boosterRate,
    chance: chance.boosterHitProb,
    ci95: wilsonInterval(boosterSuccesses, n),
  });

  const hits: ChanceHitBucket[] = Array.from({ length: chance.hitProbabilities.length }, (_, hitsIndex) => {
    const lines = linesAt(hitsIndex);
    return {
      hits: hitsIndex,
      lines,
      observed: lines / n,
      chance: chance.hitProbabilities[hitsIndex] ?? 0,
      ci95: wilsonInterval(lines, n),
    };
  });

  const standardError = chance.sdHits / Math.sqrt(n);
  const zScore = standardError > 0 ? (metrics.avgHits - chance.expectedAvgHits) / standardError : 0;

  return {
    testedDraws: n,
    avgHits: metrics.avgHits,
    avgHitsCi95: meanInterval(metrics.avgHits, chance.sdHits, n),
    chanceAvgHits: chance.expectedAvgHits,
    chanceAvgHitsBand95: meanInterval(chance.expectedAvgHits, chance.sdHits, n),
    zScore,
    consistentWithChance: Math.abs(zScore) <= 1.96,
    edgeVsChance: metrics.avgHits - chance.expectedAvgHits,
    hits,
    rates,
    chance,
  };
}

/** Formats a probability/rate for display (adapts precision to magnitude). */
export function formatProbability(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const pct = value * 100;
  if (pct === 0) return '0%';
  if (pct < 0.01) return '<0.01%';
  if (pct < 10) return `${pct.toFixed(2)}%`;
  return `${pct.toFixed(1)}%`;
}

export function formatInterval(interval: [number, number], digits = 2): string {
  return `${(interval[0] * 100).toFixed(digits)}%–${(interval[1] * 100).toFixed(digits)}%`;
}

// ---------------------------------------------------------------------------
// Coverage mode: exact chance probabilities for N disjoint 4-number lines
// ---------------------------------------------------------------------------

const DRAW_SUBSETS = 13_983_816; // C(49, 6)

export interface CoverageChance {
  lines: number;
  /** P(at least one line hits 2+ main numbers) on a random draw. */
  p2Plus: number;
  /** P(at least one line hits 3+ main numbers) on a random draw. */
  p3Plus: number;
  /** P(at least one line hits all 4 main numbers) on a random draw. */
  p4: number;
  /** P(at least one line's booster hits) on a random draw. */
  booster: number;
  expectedHitsPerLine: number;
}

/**
 * Exact inclusion–exclusion probabilities for `lines` disjoint 4-number lines
 * against one 6-of-49 draw (two lines can't both hit 4, three can't all hit 3,
 * four can't all hit 2 — so the series terminates exactly).
 */
export function coverageChance(lines: number): CoverageChance {
  const L = Math.max(1, Math.floor(lines));
  const pairs = (L * (L - 1)) / 2;
  const triples = (L * (L - 1) * (L - 2)) / 6;
  const single2 =
    choose(4, 2) * choose(45, 4) + choose(4, 3) * choose(45, 3) + choose(4, 4) * choose(45, 2);
  const single3 = choose(4, 3) * choose(45, 3) + choose(4, 4) * choose(45, 2);
  const single4 = choose(4, 4) * choose(45, 2);
  const pair2 =
    choose(4, 2) * choose(4, 2) * choose(41, 2) +
    2 * choose(4, 3) * choose(4, 2) * choose(41, 1) +
    choose(4, 3) * choose(4, 3) +
    2 * choose(4, 4) * choose(4, 2);
  const pair3 = choose(4, 3) * choose(4, 3);
  const triple2 = choose(4, 2) ** 3;
  return {
    lines: L,
    p2Plus: (L * single2 - pairs * pair2 + triples * triple2) / DRAW_SUBSETS,
    p3Plus: (L * single3 - pairs * pair3) / DRAW_SUBSETS,
    p4: (L * single4) / DRAW_SUBSETS,
    // Booster is uniform over all 49 numbers and coverage lines never repeat a
    // predicted booster, so the union of L distinct "booster = x" events is L/49.
    booster: L / 49,
    expectedHitsPerLine: (4 * 6) / 49,
  };
}
