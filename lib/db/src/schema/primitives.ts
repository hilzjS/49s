/**
 * Shared engine primitives for the UK49s prediction engine.
 *
 * These are the low-level pieces used by the SuperHybrid flip-flop engine:
 * constants, the draw shape, a frequency + recency-gap scorer, score-weighted
 * sampling and a deterministic PRNG. They carry no strategy of their own.
 *
 * These are historical statistical patterns, NOT predictions of future
 * outcomes. Lottery draws are random.
 */

import type { DrawType } from "./uk49s";

/** Main numbers per line. UK 49s draws 6; the app scores a 4-number line. */
export const MAIN_COUNT = 4;
export const MAIN_MAX = 49;
/** Booster numbers per line. */
export const BONUS_COUNT = 1;
export const BONUS_MAX = 49;
/** Minimum older draws required before a prediction can be made. */
export const MIN_TRAIN = 20;

export const DRAW_TIMES: Record<DrawType, string> = { lunchtime: "12:30", teatime: "17:49" };

/** Face of a draw the engine operates on. */
export type EngineKey = "numbers" | "bonus_numbers";

export interface EngineDraw {
  draw_date: string;
  draw_time: string;
  /** 6 main numbers. */
  numbers: number[];
  /** 1 booster number. */
  bonus_numbers: number[];
}

export interface NumberStat {
  n: number;
  count: number;
  lastSeen: number | null;
  score: number;
}

/** Weights for the frequency + recency-gap scorer. */
export interface ScoringWeights {
  hot: number;
  overdue: number;
  halfLife: number;
  power: number;
}

export const DEFAULT_SCORING_WEIGHTS: ScoringWeights = { hot: 0.62, overdue: 0.38, halfLife: 60, power: 2.2 };

/** Frequency + recency-gap scoring over recent draw history. */
export function scoreNumbers(
  draws: EngineDraw[],
  key: EngineKey,
  weights: ScoringWeights = DEFAULT_SCORING_WEIGHTS,
): NumberStat[] {
  const max = key === "numbers" ? MAIN_MAX : BONUS_MAX;
  const pickCount = key === "numbers" ? MAIN_COUNT : BONUS_COUNT;
  const counts = new Array<number>(max + 1).fill(0);
  const lastSeen = new Array<number | null>(max + 1).fill(null);
  const weighted = new Array<number>(max + 1).fill(0);
  const halfLife = weights.halfLife;

  draws.forEach((draw, index) => {
    const decay = Math.pow(0.5, index / halfLife);
    for (const n of draw[key]) {
      if (n < 1 || n > max) continue;
      counts[n] += 1;
      weighted[n] += decay;
      if (lastSeen[n] === null) lastSeen[n] = index;
    }
  });

  const totalWeighted = weighted.reduce((a, b) => a + b, 0) || 1;
  const expectedShare = 1 / max;
  const expectedGap = max / pickCount;
  const stats: NumberStat[] = [];

  for (let n = 1; n <= max; n++) {
    const share = weighted[n] / totalWeighted;
    const hotness = share / expectedShare;
    const seenAt = lastSeen[n];
    const gap = seenAt === null ? draws.length : seenAt;
    const overdue = gap / expectedGap;
    stats.push({
      n,
      count: counts[n],
      lastSeen: seenAt,
      score: weights.hot * hotness + weights.overdue * Math.min(overdue, 3),
    });
  }
  return stats;
}

export function weightedSample(pool: NumberStat[], take: number, rand: () => number, power: number): number[] {
  const items = pool.map((s) => ({ ...s, w: Math.pow(Math.max(s.score, 0.05), power) }));
  const picked: number[] = [];
  while (picked.length < take && items.length) {
    const total = items.reduce((a, b) => a + b.w, 0);
    let r = rand() * total;
    let idx = 0;
    for (let i = 0; i < items.length; i++) {
      r -= items[i].w;
      if (r <= 0) {
        idx = i;
        break;
      }
    }
    picked.push(items[idx].n);
    items.splice(idx, 1);
  }
  return picked.sort((a, b) => a - b);
}

/** Deterministic PRNG so identical inputs always yield identical lines. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedFrom(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
