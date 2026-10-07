/**
 * Super Hybrid prediction algorithm — TypeScript port of the Python strategy.
 *
 * Combines five signals to build a 4-number prediction (plus a booster):
 *   1. Frequency analysis (recent 20 draws)
 *   2. Hot/cold numbers (last 5 draws for hot)
 *   3. Last-digit analysis (top 3 preferred digits)
 *   4. Pair pattern analysis (top 5 pairs from last 10 draws)
 *   5. Deterministic randomness for tie-breaking
 *
 * Every prediction is deterministic given the same draw history, so the
 * flip-flop cycle is idempotent (re-running without new draws changes nothing).
 *
 * These are historical statistical patterns, NOT predictions of future
 * outcomes. Lottery draws are random.
 */

import { mulberry32, seedFrom } from "@workspace/db/schema";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SuperHybridResult {
  best_4: number[];
  sets_of_3: number[][];
  sets_of_2: number[][];
  booster: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function combinations<T>(arr: T[], k: number): T[][] {
  const result: T[][] = [];
  const n = arr.length;
  if (k > n || k <= 0) return result;
  const indices = Array.from({ length: k }, (_, i) => i);
  result.push(indices.map((i) => arr[i]));
  while (true) {
    let i = k - 1;
    while (i >= 0 && indices[i] === i + n - k) i--;
    if (i < 0) break;
    indices[i]++;
    for (let j = i + 1; j < k; j++) indices[j] = indices[j - 1] + 1;
    result.push(indices.map((idx) => arr[idx]));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Core algorithm
// ---------------------------------------------------------------------------

export function superHybridPrediction(
  historicalDraws: number[][],
  numMainPredict = 4,
  maxNumber = 49,
): SuperHybridResult {
  const minHistoryLen = 5;
  if (!historicalDraws || historicalDraws.length < minHistoryLen) {
    // Fallback: deterministic random numbers
    const rand = mulberry32(seedFrom("super-hybrid-fallback"));
    const predictedSet = new Set<number>();
    while (predictedSet.size < numMainPredict) {
      predictedSet.add(Math.floor(rand() * maxNumber) + 1);
    }
    const best4 = [...predictedSet].sort((a, b) => a - b);
    const fallbackBooster = Array.from({ length: maxNumber }, (_, i) => i + 1)
      .filter((n) => !predictedSet.has(n))[0] ?? 1;
    return {
      best_4: best4,
      sets_of_3: combinations(best4, 3),
      sets_of_2: combinations(best4, 2),
      booster: fallbackBooster,
    };
  }

  // All numbers from all draws (e.g. 7 per UK49s draw: 6 main + 1 booster)
  const allNumbers = historicalDraws.flat();

  // 1. Frequency analysis (recent 20 draws)
  const recentDraws = historicalDraws.slice(-20);
  const recentNumbers = recentDraws.flat();
  const frequencyCounts = new Map<number, number>();
  for (const num of recentNumbers) {
    frequencyCounts.set(num, (frequencyCounts.get(num) ?? 0) + 1);
  }
  const mostFrequent = [...frequencyCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .map(([num]) => num);

  // 2. Hot numbers (from last 5 draws)
  const last5Draws = historicalDraws.slice(-5);
  const last5Numbers = last5Draws.flat();
  const hotNumbers = new Set<number>(last5Numbers);

  // 3. Last-digit analysis (from top 10 frequent numbers)
  const top10ForDigits = mostFrequent.slice(0, 10);
  const lastDigitCounts = new Map<number, number>();
  for (const num of top10ForDigits) {
    const digit = num % 10;
    lastDigitCounts.set(digit, (lastDigitCounts.get(digit) ?? 0) + 1);
  }
  const preferredLastDigits = [...lastDigitCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .map(([digit]) => digit)
    .slice(0, 3);

  // 4. Pair pattern analysis (last 10 draws)
  const pairCounts = new Map<string, number>();
  for (const draw of historicalDraws.slice(-10)) {
    for (let i = 0; i < draw.length; i++) {
      for (let j = i + 1; j < draw.length; j++) {
        const pair = [draw[i], draw[j]].sort((a, b) => a - b);
        const key = `${pair[0]},${pair[1]}`;
        pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
      }
    }
  }
  const topPairs = [...pairCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([key]) => key.split(",").map(Number));

  // --- Build best_4 ---
  const predictedSet = new Set<number>();

  // 1. Most frequent numbers
  for (const num of mostFrequent) {
    if (predictedSet.size >= numMainPredict) break;
    if (!predictedSet.has(num)) predictedSet.add(num);
  }

  // 2. Hot numbers
  for (const num of hotNumbers) {
    if (predictedSet.size >= numMainPredict) break;
    if (!predictedSet.has(num)) predictedSet.add(num);
  }

  // 3. Numbers with preferred last digits
  for (const digit of preferredLastDigits) {
    const candidates = allNumbers
      .filter((n) => n % 10 === digit && !predictedSet.has(n))
      .sort((a, b) => (frequencyCounts.get(b) ?? 0) - (frequencyCounts.get(a) ?? 0));
    for (const num of candidates) {
      if (predictedSet.size >= numMainPredict) break;
      if (!predictedSet.has(num)) predictedSet.add(num);
    }
    if (predictedSet.size >= numMainPredict) break;
  }

  // 4. Numbers from top pairs
  for (const pair of topPairs) {
    for (const num of pair) {
      if (predictedSet.size >= numMainPredict) break;
      if (!predictedSet.has(num)) predictedSet.add(num);
    }
    if (predictedSet.size >= numMainPredict) break;
  }

  // 5. Fill remaining with high-frequency numbers (deterministic tie-break)
  const rand = mulberry32(seedFrom("super-hybrid-fill"));
  const fillCandidates = [...new Set(Array.from({ length: maxNumber }, (_, i) => i + 1).filter((n) => !predictedSet.has(n)))]
    .sort((a, b) => {
      const freqDiff = (frequencyCounts.get(b) ?? 0) - (frequencyCounts.get(a) ?? 0);
      if (freqDiff !== 0) return freqDiff;
      return rand() - 0.5;
    });
  for (const num of fillCandidates) {
    if (predictedSet.size >= numMainPredict) break;
    predictedSet.add(num);
  }

  // Final safeguard
  while (predictedSet.size < numMainPredict) {
    const num = Math.floor(rand() * maxNumber) + 1;
    predictedSet.add(num);
  }

  const best4 = [...predictedSet].sort((a, b) => a - b);

  // Booster: most frequent number not in best_4
  const booster = [...frequencyCounts.entries()]
    .filter(([num]) => !predictedSet.has(num))
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 1;

  return {
    best_4: best4,
    sets_of_3: combinations(best4, 3),
    sets_of_2: combinations(best4, 2),
    booster,
  };
}
