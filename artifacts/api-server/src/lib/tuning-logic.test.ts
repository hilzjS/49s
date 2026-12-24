/**
 * Pure decision-rule tests for the Strategy 2 auto-drought switch:
 * the cold-streak trigger and the replacement-candidate picker.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  DROUGHT_ZERO_RUN,
  isLiveDrought,
  pickDroughtCandidate,
  type DroughtCandidate,
} from "./tuning-logic";

test("isLiveDrought requires a full zero-hit streak of exactly minRun results", () => {
  assert.equal(isLiveDrought([]), false);
  assert.equal(isLiveDrought([0, 0, 0, 0, 0]), false, "five zeros is not enough for a six-run");
  assert.equal(isLiveDrought([0, 0, 0, 0, 0, 0]), true);
  assert.equal(isLiveDrought([0, 0, 0, 0, 0, 1]), false, "a hit anywhere breaks the streak");
  assert.equal(isLiveDrought([1, 0, 0, 0, 0, 0]), false);
});

test("isLiveDrought only looks at the newest minRun results and ignores older history", () => {
  assert.equal(isLiveDrought([0, 0, 0, 0, 0, 0, 3]), true, "an older hit does not break a current streak");
  assert.equal(isLiveDrought([0, 0, 0, 0, 0, 3, 0]), false);
});

test("isLiveDrought treats unscored (null) results as breaking the streak", () => {
  assert.equal(isLiveDrought([0, 0, 0, 0, 0, null]), false);
  assert.equal(isLiveDrought([0, 0, 0, 0, null, 0]), false);
});

test("isLiveDrought honours a custom minRun", () => {
  assert.equal(isLiveDrought([0, 0, 0], 3), true);
  assert.equal(isLiveDrought([0, 0], 3), false);
});

function candidate(id: string, avgHits: number, zVsChance: number, zVsLive: number | null = null): DroughtCandidate {
  return {
    id,
    label: `Candidate ${id}`,
    oos: { testedDraws: 240, avgHits },
    zVsChance,
    zVsLive,
  };
}

test("pickDroughtCandidate prefers a statistically significant challenger with the best OOS average", () => {
  const picks = pickDroughtCandidate([
    candidate("a", 0.85, 2.4, 2.1),
    candidate("b", 0.80, 1.2, 1.0),
    candidate("c", 0.90, 2.0, 1.8),
  ]);
  assert.equal(picks?.id, "c", "best significant average wins over a higher z");
});

test("pickDroughtCandidate falls back to the best OOS average when nothing is significant", () => {
  const picks = pickDroughtCandidate([
    candidate("a", 0.85, 1.9),
    candidate("b", 0.88, 1.5),
  ]);
  assert.equal(picks?.id, "b");
});

test("pickDroughtCandidate never picks the live candidate itself", () => {
  const picks = pickDroughtCandidate(
    [candidate("ensemble", 0.95, 3.0, null), candidate("a", 0.70, 0.5, null)],
    "ensemble",
  );
  assert.equal(picks?.id, "a");
  assert.equal(pickDroughtCandidate([candidate("ensemble", 0.95, 3.0, null)], "ensemble"), null);
});

test("pickDroughtCandidate ignores candidates with no tested draws and empty lists", () => {
  assert.equal(pickDroughtCandidate([]), null);
  const untested = candidate("a", 0, 0);
  untested.oos.testedDraws = 0;
  assert.equal(pickDroughtCandidate([untested]), null);
});

test("pickDroughtCandidate tie-breaks on zVsLive when averages match", () => {
  const picks = pickDroughtCandidate([
    candidate("a", 0.80, 1.0, 0.5),
    candidate("b", 0.80, 1.0, 1.5),
  ]);
  assert.equal(picks?.id, "b");
});

test("DROUGHT_ZERO_RUN is six — a streak that is rare (~0.8%) by chance alone", () => {
  assert.equal(DROUGHT_ZERO_RUN, 6);
});
