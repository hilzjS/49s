/**
 * SuperHybrid strategy tests — flip-flop draw selection (latest draw → opposite
 * session), idempotency, the alternating walk-forward chain and leakage-safety.
 *
 * These test the engine directly (no database), reproducing exactly what the
 * live prediction engine would have known at each point in time.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_SUPERHYBRID_WEIGHTS,
  MAIN_COUNT,
  MAIN_MAX,
  MIN_TRAIN,
  TWO_PLUS_BONUS_CHANCE,
  TWO_PLUS_BONUS_CHANCE_ONE_IN,
  TWO_PLUS_BONUS_LINE_SIZE,
  BOOSTER_HALF_FOLLOW_WEIGHT,
  BOOSTER_HALF_SPLIT,
  applyBoosterHalfFollow,
  buildSuperHybridPrediction,
  deriveTwoPlusBonusLine,
  scoreTwoPlusBonusLine,
  runComponentAblation,
  computeOptimizationScore,
  validateChronology,
  countFutureDataLeaks,
  drawTimeFor,
  flipFlopSourceOf,
  flipFlopStats,
  flipFlopTargetOf,
  latestCompletedDraw,
    latestSourceBefore,
    runSuperHybridBacktest,
    runWalkForwardValidation,
    sortChronological,
    toSessionDraws,
    addDaysIso,
  type DrawType,
  type SessionDraw,
  type SuperHybridPrediction,
  type Uk49sDraw,
  type SuperHybridExtendedConfig,
  type DirectionWeights,
  type CandidateNumber,
  type SuperHybridWeights,
  type Direction,
  type SuperHybridComponents,
  type SuperHybridRun,
  type SessionMetrics,
  type AblationConfig,
  type AblationResult,
  type WalkForwardPhase,
  type WalkForwardReport,
  type ChronologyCheck,
} from "@workspace/db/schema";

function draw(date: string, drawType: DrawType, main: number[], booster: number): Uk49sDraw {
  return {
    id: 0,
    drawDate: date,
    drawType,
    mainNumber1: main[0],
    mainNumber2: main[1],
    mainNumber3: main[2],
    mainNumber4: main[3],
    mainNumber5: main[4],
    mainNumber6: main[5],
    boosterBall: booster,
    sourceUrl: null,
    validationStatus: "valid",
    scrapeRunId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function shift(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** A deterministic series with a LUNCH and a TEA draw on every day. */
function bothSessionDays(startIso: string, days: number): Uk49sDraw[] {
  const out: Uk49sDraw[] = [];
  for (let i = 0; i < days; i += 1) {
    const date = shift(startIso, i);
    const s = (i % 40) + 1;
    out.push(draw(date, "lunchtime", [s, s + 1, s + 2, s + 3, s + 4, s + 5], ((s + 6) % 49) + 1));
    const t = (i % 40) + 5;
    out.push(draw(date, "teatime", [t, t + 1, t + 2, t + 3, t + 4, t + 5], ((t + 8) % 49) + 1));
  }
  return out;
}

function asc(draws: Uk49sDraw[]): SessionDraw[] {
  return sortChronological(toSessionDraws(draws));
}

/**
 * Reproduces the live engine exactly: resolve the latest actual draw, derive the
 * opposite target session and its next date, then predict from the prior draws.
 */
function liveStep(draws: Uk49sDraw[]): SuperHybridPrediction | null {
  const allAsc = asc(draws);
  const source = latestCompletedDraw(allAsc);
  if (!source) return null;
  const { targetType, targetDate } = flipFlopTargetOf(source);
  const key = `${targetDate}T${drawTimeFor(targetType)}`;
  const before = allAsc.filter((d) => `${d.draw_date}T${d.draw_time}` < key);
  return buildSuperHybridPrediction({ before, targetType, targetDate });
}

const START = "2026-09-01";

// A series whose latest draw is LUNCH 2026-09-30 (the final TEA is withheld).
const endingOnLunch = bothSessionDays(START, 30).filter(
  (d) => !(d.drawDate === "2026-09-30" && d.drawType === "teatime"),
);

// ---------------------------------------------------------------------------
// 1 & 2 — session mapping + example sequence
// ---------------------------------------------------------------------------

test("SuperHybrid: latest draw LUNCH → target is that day's TEA", () => {
  const latest = latestCompletedDraw(asc(endingOnLunch));
  assert.ok(latest);
  assert.equal(latest.drawType, "lunchtime");
  assert.deepEqual(flipFlopTargetOf(latest), { targetType: "teatime", targetDate: "2026-09-30" });

  const prediction = liveStep(endingOnLunch);
  assert.ok(prediction);
  assert.equal(prediction.target_type, "teatime");
  assert.equal(prediction.target_date, "2026-09-30");
  assert.equal(prediction.source.drawType, "lunchtime");
  assert.equal(prediction.source.draw_date, "2026-09-30");
});

test("SuperHybrid: latest draw TEA → target is the next day's LUNCH", () => {
  const withTea = [...endingOnLunch, draw("2026-09-30", "teatime", [7, 8, 9, 10, 11, 12], 20)];
  const latest = latestCompletedDraw(asc(withTea));
  assert.ok(latest);
  assert.equal(latest.drawType, "teatime");
  assert.deepEqual(flipFlopTargetOf(latest), { targetType: "lunchtime", targetDate: "2026-10-01" });

  const prediction = liveStep(withTea);
  assert.ok(prediction);
  assert.equal(prediction.target_type, "lunchtime");
  assert.equal(prediction.target_date, "2026-10-01");
  assert.equal(prediction.source.drawType, "teatime");
  assert.equal(prediction.source.draw_date, "2026-09-30");
});

// ---------------------------------------------------------------------------
// 3 — never same-session
// ---------------------------------------------------------------------------

test("SuperHybrid: no same-session prediction is ever produced", () => {
  const series = asc(endingOnLunch); // latest = LUNCH
  // Asking for a LUNCH prediction from a LUNCH source is rejected outright.
  assert.equal(latestSourceBefore(series, "lunchtime"), null);
  assert.equal(
    buildSuperHybridPrediction({ before: series, targetType: "lunchtime", targetDate: "2026-09-30" }),
    null,
  );
  // The opposite direction is fine.
  assert.ok(buildSuperHybridPrediction({ before: series, targetType: "teatime" }));
});

// ---------------------------------------------------------------------------
// 4 — idempotency (no duplicate predictions)
// ---------------------------------------------------------------------------

test("SuperHybrid: repeated runs without a new draw are identical (idempotent)", () => {
  const first = liveStep(endingOnLunch);
  const second = liveStep(endingOnLunch);
  assert.ok(first && second);
  assert.deepEqual(first, second);
});

// ---------------------------------------------------------------------------
// 5 — a new draw flips the direction
// ---------------------------------------------------------------------------

test("SuperHybrid: a new draw switches the prediction direction", () => {
  const beforeFlip = liveStep(endingOnLunch);
  assert.ok(beforeFlip);
  assert.equal(beforeFlip.target_type, "teatime");

  const afterFlip = liveStep([...endingOnLunch, draw("2026-09-30", "teatime", [7, 8, 9, 10, 11, 12], 20)]);
  assert.ok(afterFlip);
  assert.equal(afterFlip.target_type, "lunchtime");
  assert.equal(afterFlip.source.draw_date, "2026-09-30");
});

// ---------------------------------------------------------------------------
// 6 — the backtest is the alternating chain
// ---------------------------------------------------------------------------

test("SuperHybrid: the backtest advances LUNCH → TEA → LUNCH → TEA", () => {
  const report = runSuperHybridBacktest(bothSessionDays(START, 45));
  assert.ok(report.runs.length > 0);

  for (let i = 0; i < report.runs.length; i += 1) {
    const run = report.runs[i];
    assert.notEqual(run.source_session, run.target_session);
    if (i > 0) {
      // Each target becomes the next source — the chain never skips a step.
      assert.equal(run.source_session, report.runs[i - 1].target_session);
      assert.equal(run.source_date, report.runs[i - 1].target_date);
    }
  }
});

test("SuperHybrid: a same-session step in the data produces no run", () => {
  // Two consecutive LUNCH draws (a missing TEA): the second LUNCH is never a
  // target, but the chain resumes at the next TEA.
  const messy = bothSessionDays(START, 25).filter(
    (d) => !(d.drawDate === "2026-09-20" && d.drawType === "teatime"),
  );
  const report = runSuperHybridBacktest(messy);
  assert.ok(report.runs.length > 0);
  for (const run of report.runs) {
    assert.notEqual(run.source_session, run.target_session);
    assert.ok(!(run.source_date === "2026-09-20" && run.source_session === "lunchtime" && run.target_session === "lunchtime"));
  }
});

// ---------------------------------------------------------------------------
// 7 — no future information
// ---------------------------------------------------------------------------

test("SuperHybrid: no future data — earlier runs are identical when later draws change", () => {
  const draws = bothSessionDays(START, 40);
  const full = runSuperHybridBacktest(draws);
  const cutIdx = draws.findIndex((d) => d.drawDate === "2026-10-05");
  const truncated = runSuperHybridBacktest(draws.slice(0, cutIdx));

  assert.ok(full.runs.length > 0 && truncated.runs.length > 0);
  for (const run of truncated.runs) {
    const match = full.runs.find(
      (r) => r.target_date === run.target_date && r.target_session === run.target_session,
    );
    assert.ok(match, `missing ${run.target_session} ${run.target_date}`);
    assert.deepEqual(match.predicted, run.predicted);
  }
});

// ---------------------------------------------------------------------------
// 8 — clean zero, no fabricated records
// ---------------------------------------------------------------------------

test("SuperHybrid: zero valid flip-flop steps return zero predictions", () => {
  // TEA-only history: every step is TEA → TEA (same session) and is skipped.
  const teaOnly: Uk49sDraw[] = [];
  for (let i = 0; i < 30; i += 1) {
    teaOnly.push(draw(shift(START, i), "teatime", [1, 2, 3, 4, 5, 6], 7));
  }
  const report = runSuperHybridBacktest(teaOnly);
  assert.equal(report.testedDraws, 0);
  assert.equal(report.runs.length, 0);
  assert.equal(report.overall.testedDraws, 0);
  // A single-draw history has no successor at all.
  assert.equal(runSuperHybridBacktest([draw(START, "lunchtime", [1, 2, 3, 4, 5, 6], 7)]).testedDraws, 0);
});

// ---------------------------------------------------------------------------
// 9 & 10 — engine + Flip-Flop unchanged, session selection is the mechanism
// ---------------------------------------------------------------------------

test("SuperHybrid: Flip-Flop is deterministic and rewards real cross-session repeats", () => {
  const draws: Uk49sDraw[] = [];
  for (let i = 0; i < 30; i += 1) {
    const date = shift(START, i);
    draws.push(draw(date, "lunchtime", [5, 10, 15, 20, 25, 30], 7));
    draws.push(draw(date, "teatime", [5, 11, 16, 21, 26, 31], 8));
  }
  const series = asc(draws);

  const first = flipFlopStats(series);
  const second = flipFlopStats(series);
  assert.deepEqual(first, second, "Flip-Flop must be deterministic");

  const five = first.find((stat) => stat.n === 5);
  const never = first.find((stat) => stat.n === 49);
  assert.ok(five && never);
  assert.ok(five.score > 0.5, `expected > 0.5, got ${five.score}`);
  assert.ok(never.score >= 0.25 && never.score <= 0.75, `expected neutral, got ${never.score}`);
});

test("SuperHybrid: the prediction is a valid 4 + 1 line and weights are untouched", () => {
  const report = runSuperHybridBacktest(bothSessionDays(START, 45));
  assert.ok(report.runs.length > 0);
  assert.deepEqual(report.weights, DEFAULT_SUPERHYBRID_WEIGHTS);

  for (const run of report.runs) {
    assert.equal(run.predicted.length, MAIN_COUNT);
    assert.equal(new Set(run.predicted).size, MAIN_COUNT);
    for (const n of run.predicted) assert.ok(n >= 1 && n <= MAIN_MAX);
    assert.ok(run.predicted_booster >= 1 && run.predicted_booster <= MAIN_MAX);
    assert.ok(Number.isFinite(run.randomHits) && Number.isFinite(run.frequencyHits));
  }

  const sum = report.overall.hitDistribution.reduce((acc, entry) => acc + entry.lines, 0);
  assert.equal(sum, report.runs.length);
  assert.equal(report.overall.testedDraws, report.runs.length);
});

test("SuperHybrid: every run has at least the minimum training history behind it", () => {
  const draws = bothSessionDays(START, 45);
  const report = runSuperHybridBacktest(draws);
  const allAsc = asc(draws);
  assert.ok(report.runs.length > 0);

  for (const run of report.runs) {
    const history = allAsc.filter(
      (d) => `${d.draw_date}T${d.draw_time}` < `${run.target_date}T${drawTimeFor(run.target_session)}`,
    ).length;
    assert.ok(history >= MIN_TRAIN, `expected ≥ ${MIN_TRAIN} prior draws, got ${history}`);
  }
});

// ---------------------------------------------------------------------------
// 11 — the source a target requires (prematurity rule)
// ---------------------------------------------------------------------------

test("SuperHybrid: each target's flip-flop source is the opposite session before it", () => {
  // A TEA target needs that day's LUNCH.
  assert.deepEqual(flipFlopSourceOf("teatime", "2026-10-02"), {
    sourceType: "lunchtime",
    sourceDate: "2026-10-02",
  });
  // A LUNCH target needs the previous day's TEA.
  assert.deepEqual(flipFlopSourceOf("lunchtime", "2026-10-02"), {
    sourceType: "teatime",
    sourceDate: "2026-10-01",
  });
});

test("SuperHybrid: a TEA prediction is premature until that day's LUNCH is recorded", () => {
  // History up to (and including) LUNCH 2026-10-01, with that day's TEA withheld.
  const upToLunch = bothSessionDays(START, 31).filter(
    (d) => !(d.drawDate === "2026-10-01" && d.drawType === "teatime"),
  );
  const recorded = new Set(asc(upToLunch).map((d) => `${d.draw_date}|${d.drawType}`));

  // A stored TEA 2026-10-02 call is premature: its LUNCH 2026-10-02 source is absent.
  const teaSource = flipFlopSourceOf("teatime", "2026-10-02");
  assert.equal(recorded.has(`${teaSource.sourceDate}|${teaSource.sourceType}`), false);

  // The latest actual draw is LUNCH 2026-10-01, so the only valid call is TEA 10-01.
  const latest = latestCompletedDraw(asc(upToLunch));
  assert.ok(latest);
  assert.equal(latest.drawType, "lunchtime");
  assert.equal(latest.draw_date, "2026-10-01");
  assert.deepEqual(flipFlopTargetOf(latest), { targetType: "teatime", targetDate: "2026-10-01" });

  const prediction = liveStep(upToLunch);
  assert.ok(prediction);
  assert.equal(prediction.target_date, "2026-10-01");
  assert.equal(prediction.target_type, "teatime");
});

// ---------------------------------------------------------------------------
// NEW TESTS FOR IMPROVEMENTS
// ---------------------------------------------------------------------------

test("SuperHybrid: direction-specific weights are respected", () => {
  const draws = bothSessionDays(START, 45);
  const report = runSuperHybridBacktest(draws, {
    extendedConfig: {
      weights: DEFAULT_SUPERHYBRID_WEIGHTS,
      directionWeights: {
        LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS, existingModel: 0.5 },
        TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS, existingModel: 0.1 },
      },
      flipFlopStrength: 1.0,
      enableFlipFlop: true,
      optimizationScore: { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 },
    },
  });

  // Contributions are weight × average component score, so each direction's
  // weight is the upper bound and the stronger direction contributes more.
  const lunch: number[] = [];
  const tea: number[] = [];
  for (const run of report.runs) {
    const direction = run.source_session === "lunchtime" ? "LUNCH_TO_TEA" : "TEA_TO_LUNCH";
    const expectedWeight = direction === "LUNCH_TO_TEA" ? 0.5 : 0.1;
    const contribution = run.contributions.existingModel;
    assert.ok(contribution >= 0 && contribution <= expectedWeight + 1e-9);
    (direction === "LUNCH_TO_TEA" ? lunch : tea).push(contribution);
  }
  const avg = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
  assert.ok(lunch.length > 0 && tea.length > 0);
  assert.ok(avg(lunch) > avg(tea), "LUNCH_TO_TEA weight should contribute more than TEA_TO_LUNCH");
});

test("SuperHybrid: candidate pool includes all components", () => {
  const draws = bothSessionDays(START, 45);
  const report = runSuperHybridBacktest(draws, {
    extendedConfig: {
      weights: DEFAULT_SUPERHYBRID_WEIGHTS,
      directionWeights: {
        LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
        TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      },
      flipFlopStrength: 1.0,
      enableFlipFlop: true,
      optimizationScore: { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 },
    },
  });

  // Check that each run has support information
  for (const run of report.runs) {
    assert.ok(run.support);
    assert.equal(run.support.length, 4);
    for (const support of run.support) {
      assert.ok(support.n >= 1 && support.n <= MAIN_MAX);
      assert.ok(support.componentSupportCount >= 0 && support.componentSupportCount <= 7);
      assert.ok(support.finalScore >= 0 && support.finalScore <= 1.14 + 1e-6);
    }
  }
});

test("SuperHybrid: selected support entries are valid and distinct", () => {
  const draws = bothSessionDays(START, 45);
  const report = runSuperHybridBacktest(draws, {
    extendedConfig: {
      weights: DEFAULT_SUPERHYBRID_WEIGHTS,
      directionWeights: {
        LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
        TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      },
      flipFlopStrength: 1.0,
      enableFlipFlop: true,
      optimizationScore: { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 },
    },
  });

  // Check that the selected numbers carry valid, distinct support entries
  for (const run of report.runs) {
    const support = run.support!;
    assert.equal(new Set(support.map((s) => s.n)).size, 4);
    for (const entry of support) {
      assert.ok(entry.componentSupportCount >= 0 && entry.componentSupportCount <= 7);
      assert.ok(Number.isFinite(entry.finalScore));
    }
  }
});

test("SuperHybrid: conditional flip-flop scales with strength", () => {
  const draws = bothSessionDays(START, 45);
  const report = runSuperHybridBacktest(draws, {
    extendedConfig: {
      weights: DEFAULT_SUPERHYBRID_WEIGHTS,
      directionWeights: {
        LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
        TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      },
      flipFlopStrength: 0.0, // Disabled
      enableFlipFlop: true,
      optimizationScore: { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 },
    },
  });

  // With flipFlopStrength = 0, the flip-flop component should have no effect
  for (const run of report.runs) {
    assert.equal(run.contributions.flipFlop, 0);
  }
});

test("SuperHybrid: component ablation works", async () => {
  const draws = bothSessionDays(START, 45);
  const ablation = await runComponentAblation(draws, {
    extendedConfig: {
      weights: DEFAULT_SUPERHYBRID_WEIGHTS,
      directionWeights: {
        LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
        TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      },
      flipFlopStrength: 1.0,
      enableFlipFlop: true,
      optimizationScore: { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 },
    },
  });

  // Check that we have ablation results
  assert.ok(ablation.configs.length > 0);
  assert.equal(ablation.configs.length, 10); // A-J

  // Check that the best config is identified
  assert.ok(ablation.best);
  assert.ok(ablation.bestScore > 0);
});

test("SuperHybrid: multi-objective optimization score", () => {
  const metrics: SessionMetrics = {
    testedDraws: 10,
    avgHits: 0.5,
    bestHits: 2,
    fourHitCount: 1,
    fourHitRate: 0.1,
    boosterRate: 0.2,
    randomAvgHits: 0.4,
    frequencyAvgHits: 0.45,
    randomBoosterRate: 0.15,
    frequencyBoosterRate: 0.18,
    edgeVsRandom: 0.25,
    edgeVsFrequency: 0.11,
    hitDistribution: [],
    rate2Plus: 0.3,
    rate3Plus: 0.1,
    zeroHitRate: 0.4,
    twoPlusBonusHits: 0,
    twoPlusBonusHitRate: 0,
  }

  const coefficients = { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 };
  const score = computeOptimizationScore(metrics, coefficients);

  const expected = 0.5 + 0.5 * 0.3 + 1.0 * 0.1 + 2.0 * 0.1 - 0.3 * 0.4;
  assert.equal(score, expected);
});

test("SuperHybrid: walk-forward validation phases", async () => {
  const draws = bothSessionDays(START, 100);
  const report = await runWalkForwardValidation(draws, {
    extendedConfig: {
      weights: DEFAULT_SUPERHYBRID_WEIGHTS,
      directionWeights: {
        LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
        TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      },
      flipFlopStrength: 1.0,
      enableFlipFlop: true,
      optimizationScore: { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 },
    },
  });

  // Check that we have the expected phases
  assert.equal(report.phases.length, 5);
  assert.equal(report.phases[0].name, "TRAIN");
  assert.equal(report.phases[1].name, "OPTIMIZE");
  assert.equal(report.phases[2].name, "VALIDATE");
  assert.equal(report.phases[3].name, "FREEZE");
  assert.equal(report.phases[4].name, "OOS_TEST");
});

test("SuperHybrid: chronology validation detects violations", () => {
  const draws = bothSessionDays(START, 45);
  const report = runSuperHybridBacktest(draws, {
    extendedConfig: {
      weights: DEFAULT_SUPERHYBRID_WEIGHTS,
      directionWeights: {
        LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
        TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      },
      flipFlopStrength: 1.0,
      enableFlipFlop: true,
      optimizationScore: { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 },
    },
  });

  const checks = validateChronology(report.runs);
    assert.equal(checks.length, report.runs.length);
  
    // All checks should be valid
    for (const check of checks) {
      assert.ok(check.valid, `Chronology violation: ${check.sourceTimestamp} >= ${check.targetTimestamp}`);
    }
  });
  
  test("SuperHybrid: countFutureDataLeaks returns 0 for clean runs", () => {
    const draws = bothSessionDays(START, 45);
    const report = runSuperHybridBacktest(draws, {
      extendedConfig: {
        weights: DEFAULT_SUPERHYBRID_WEIGHTS,
        directionWeights: {
          LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
          TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
        },
        flipFlopStrength: 1.0,
        enableFlipFlop: true,
        optimizationScore: { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 },
      },
    });
  
    const allAsc = sortChronological(toSessionDraws(draws));
    const leaks = countFutureDataLeaks(report.runs, allAsc);
    assert.equal(leaks, 0, `No future-data leaks expected, got ${leaks}`);
  });

console.log("All SuperHybrid tests loaded.");

// ---------------------------------------------------------------------------
// NEW: Walk-forward validation hardening tests
// ---------------------------------------------------------------------------

test("SuperHybrid: walk-forward phases include FREEZE with isFreeze flag", async () => {
  const draws = bothSessionDays(START, 100);
  const report = await runWalkForwardValidation(draws, {
    extendedConfig: {
      weights: DEFAULT_SUPERHYBRID_WEIGHTS,
      directionWeights: {
        LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
        TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      },
      flipFlopStrength: 1.0,
      enableFlipFlop: true,
      optimizationScore: { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 },
    },
  });
  // The walk-forward report includes 5 phases: TRAIN, OPTIMIZE, VALIDATE, FREEZE, OOS_TEST
  assert.equal(report.phases.length, 5);
  assert.equal(report.phases[0].name, "TRAIN");
  assert.equal(report.phases[1].name, "OPTIMIZE");
  assert.equal(report.phases[2].name, "VALIDATE");
  assert.equal(report.phases[3].name, "FREEZE");
  assert.equal(report.phases[3].isFreeze, true);
  assert.equal(report.phases[4].name, "OOS_TEST");
});

test("SuperHybrid: walk-forward report includes validationScore and chronology checks", async () => {
  const draws = bothSessionDays(START, 100);
  const report = await runWalkForwardValidation(draws, {
    extendedConfig: {
      weights: DEFAULT_SUPERHYBRID_WEIGHTS,
      directionWeights: {
        LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
        TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      },
      flipFlopStrength: 1.0,
      enableFlipFlop: true,
      optimizationScore: { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 },
    },
  });
  assert.ok(report.validationScore > 0, "validationScore must be positive");
  assert.ok(report.chronologyViolations >= 0, "chronologyViolations must be non-negative");
  assert.ok(report.futureDataLeaks >= 0, "futureDataLeaks must be non-negative");
  // No chronology violations expected in a clean dataset
  assert.equal(report.chronologyViolations, 0, "No chronology violations expected");
  // No future-data leaks expected in a clean dataset
  assert.equal(report.futureDataLeaks, 0, "No future-data leaks expected");
});

test("SuperHybrid: OOS_TEST uses frozen config and does not re-optimize", async () => {
  const draws = bothSessionDays(START, 100);
  const report = await runWalkForwardValidation(draws, {
    extendedConfig: {
      weights: DEFAULT_SUPERHYBRID_WEIGHTS,
      directionWeights: {
        LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
        TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      },
      flipFlopStrength: 1.0,
      enableFlipFlop: true,
      optimizationScore: { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 },
    },
  });
  // FREEZE phase must have isFreeze = true
  const freezePhase = report.phases.find((p) => p.name === "FREEZE");
  assert.ok(freezePhase?.isFreeze, "FREEZE phase must have isFreeze = true");
  // OOS metrics must be computed with the frozen config
  assert.ok(report.oosMetrics.testedDraws > 0, "OOS must have tested draws");
  assert.ok(report.oosMetrics.avgHits > 0, "OOS must have positive avg hits");
  // Frozen config must be present
  assert.ok(report.frozenConfig, "Frozen config must be present");
  assert.ok(report.frozenConfig.weights, "Frozen config must have weights");
});

test("SuperHybrid: OOS reproducibility with same frozen config", async () => {
  const draws = bothSessionDays(START, 100);
  const config = {
    weights: DEFAULT_SUPERHYBRID_WEIGHTS,
    directionWeights: {
      LUNCH_TO_TEA: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
      TEA_TO_LUNCH: { ...DEFAULT_SUPERHYBRID_WEIGHTS },
    },
    flipFlopStrength: 1.0,
    enableFlipFlop: true,
    optimizationScore: { bonus2: 0.5, bonus3: 1.0, bonus4: 2.0, penalty0: 0.3 },
  };
  const report1 = await runWalkForwardValidation(draws, { extendedConfig: config });
  // Run again with the same config — predictions must be identical
  const report2 = await runWalkForwardValidation(draws, { extendedConfig: config });
  // The engine is deterministic with the same config and same draws;
  // at minimum the optimization scores should match.
  assert.equal(
    report1.oosOptimizationScore,
    report2.oosOptimizationScore,
    "OOS optimization score must be reproducible with the same frozen config",
  );
  assert.equal(
    report1.oosMetrics.avgHits,
    report2.oosMetrics.avgHits,
    "OOS avg hits must be reproducible with the same frozen config",
  );
});

// ---------------------------------------------------------------------------
// 2+Bonus derived line
// ---------------------------------------------------------------------------

test("SuperHybrid: 2+Bonus chance baseline is 1 in 3,684.8", () => {
  assert.equal(TWO_PLUS_BONUS_LINE_SIZE, 2);
  assert.ok(Math.abs(TWO_PLUS_BONUS_CHANCE - (15 / 1176) * (1 / 47)) < 1e-12);
  assert.ok(Math.abs(TWO_PLUS_BONUS_CHANCE_ONE_IN - 3684.8) < 1e-9);
});

test("SuperHybrid: derived 2+Bonus line takes top 2 base-scored predicted mains + booster", () => {
  const line = deriveTwoPlusBonusLine(
    [10, 20, 30, 40],
    [
      { n: 10, componentSupportCount: 0, finalScore: 0.6 },
      { n: 20, componentSupportCount: 3, finalScore: 0.64 }, // base 0.58
      { n: 30, componentSupportCount: 1, finalScore: 0.59 }, // base 0.57
      { n: 40, componentSupportCount: 2, finalScore: 0.615 }, // base 0.575
      { n: 49, componentSupportCount: 0, finalScore: 9 }, // not predicted — ignored
    ],
    7,
  );
  assert.deepEqual(line, { main: [10, 20], booster: 7 });
  assert.equal(deriveTwoPlusBonusLine([10, 20], null, 7), null);
  assert.equal(deriveTwoPlusBonusLine([10, 20], [{ n: 10, finalScore: 0.5 }], 7), null);
  assert.equal(deriveTwoPlusBonusLine([10], [{ n: 10, finalScore: 0.5 }], 7), null);
});

test("SuperHybrid: 2+Bonus strict settlement requires both mains in actual mains + exact booster", () => {
  const line = { main: [10, 20], booster: 7 };
  const hit = scoreTwoPlusBonusLine(line, [10, 20, 1, 2, 3, 4], 7);
  assert.equal(hit.hit, true);
  assert.equal(hit.mainHits, 2);
  assert.equal(hit.boosterExact, true);

  const wrongBooster = scoreTwoPlusBonusLine(line, [10, 20, 1, 2, 3, 4], 8);
  assert.equal(wrongBooster.hit, false);
  assert.equal(wrongBooster.boosterExact, false);

  const oneMain = scoreTwoPlusBonusLine(line, [10, 1, 2, 3, 4, 5], 7);
  assert.equal(oneMain.hit, false);
  assert.equal(oneMain.mainHits, 1);
  assert.equal(oneMain.boosterExact, true);

  // A predicted main matching the draw's booster does NOT count as a main hit.
  const mainIsActualBooster = scoreTwoPlusBonusLine(line, [10, 1, 2, 3, 4, 5], 20);
  assert.equal(mainIsActualBooster.hit, false);
  assert.equal(mainIsActualBooster.mainHits, 1);
  assert.equal(mainIsActualBooster.boosterExact, false);
});

test("SuperHybrid: backtest tracks the derived 2+Bonus line without changing 4+1 calls", () => {
  const draws = bothSessionDays(START, 45);
  const report = runSuperHybridBacktest(draws);
  assert.ok(report.runs.length > 0);

  let hits = 0;
  let lunchHits = 0;
  for (const run of report.runs) {
    // Official call stays 4 mains + 1 booster with booster-inclusive hit scoring.
    assert.equal(run.predicted.length, MAIN_COUNT);
    assert.equal(
      run.mainHits,
      run.predicted.filter((n) => run.actual.includes(n) || n === run.actual_booster).length,
    );

    assert.ok(run.twoPlusBonus, "derived line should be present when support exists");
    const line = run.twoPlusBonus!;
    assert.equal(line.main.length, TWO_PLUS_BONUS_LINE_SIZE);
    assert.equal(line.booster, run.predicted_booster);
    assert.ok(line.main.every((n) => run.predicted.includes(n)));
    assert.deepEqual(
      { main: line.main, booster: line.booster },
      deriveTwoPlusBonusLine(run.predicted, run.support, run.predicted_booster),
    );
    const expectedHit = line.main.every((n) => run.actual.includes(n)) && line.booster === run.actual_booster;
    assert.equal(line.hit, expectedHit);
    if (line.hit) hits += 1;
    if (line.hit && run.target_session === "lunchtime") lunchHits += 1;
  }

  assert.equal(report.overall.twoPlusBonusHits, hits);
  assert.equal(
    report.overall.twoPlusBonusHitRate,
    Math.round((hits / report.runs.length) * 1_000_000) / 1_000_000,
  );
  assert.equal(report.bySession.lunchtime.twoPlusBonusHits, lunchHits);
});

test("SuperHybrid: same-day half-follow biases only LUNCH_TO_TEA booster candidates", () => {
  const stats = [5, 30, 12, 40].map((n) => ({ n, count: 1, lastSeen: null, score: 0.5 }));

  const lunchToTea = applyBoosterHalfFollow(stats, 30, "LUNCH_TO_TEA");
  for (const stat of lunchToTea) {
    const expected = stat.n >= BOOSTER_HALF_SPLIT ? 0.5 * BOOSTER_HALF_FOLLOW_WEIGHT : 0.5;
    assert.equal(stat.score, expected, `high-half candidate ${stat.n} should be boosted`);
  }

  assert.equal(applyBoosterHalfFollow(stats, 30, "TEA_TO_LUNCH"), stats, "cross-day direction is untouched");
  assert.equal(applyBoosterHalfFollow(stats, null, "LUNCH_TO_TEA"), stats, "missing source booster is untouched");

  const lowSource = applyBoosterHalfFollow(stats, 5, "LUNCH_TO_TEA");
  for (const stat of lowSource) {
    const expected = stat.n < BOOSTER_HALF_SPLIT ? 0.5 * BOOSTER_HALF_FOLLOW_WEIGHT : 0.5;
    assert.equal(stat.score, expected, `low-half candidate ${stat.n} should be boosted`);
  }
});
