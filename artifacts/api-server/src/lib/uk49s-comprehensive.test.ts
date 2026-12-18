/**
 * UK49s Comprehensive Tests
 *
 * Tests for the scraper, the shared engine primitives (scoring) and data
 * integrity. The prediction engine itself (SuperHybrid flip-flop) is covered by
 * `superhybrid.test.ts`.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { parseRecords, type ScrapeStats } from "./uk49s-scraper";
import {
  DEFAULT_EXTENDED_CONFIG,
  DEFAULT_SCORING_WEIGHTS,
  DRAW_TIMES,
  MAIN_COUNT,
  MIN_TRAIN,
  countMainHits,
  drawToNumbers,
  isDrawnHit,
  runSuperHybridBacktest,
  runWalkForwardValidation,
  scoreNumbers,
  sortChronological,
  toSessionDraws,
  type EngineDraw,
  type Uk49sDraw,
} from "@workspace/db/schema";

// ============================================
// SCRAPER TESTS
// ============================================

function createStats(): ScrapeStats {
  return {
    urlsRequested: 0,
    recordsDiscovered: 0,
    recordsAccepted: 0,
    duplicatesRemoved: 0,
    recordsRejected: 0,
    parsingErrors: 0,
    failedUrls: [],
    validationErrors: [],
    fromCache: false,
  };
}

test("Scraper: 2015 Lunchtime fixture parses complete rows and separates booster ball", () => {
  const html = `
    <h2>January 2015</h2>
    <table><tr><td>01/01/2015</td><td>01</td><td>07</td><td>13</td><td>25</td><td>36</td><td>49</td><td>08</td></tr>
    <tr><td>02/01/2015</td><td>02</td><td>08</td><td>14</td><td>26</td><td>37</td><td>48</td><td>09</td></tr></table>
    <h2>February 2015</h2>
    <div class="draw-result">01/02/2015 03 09 15 27 38 47 Booster 10</div>
  `;
  const result = parseRecords(html, "lunchtime", 2015, createStats());
  assert.equal(result.length, 3);
  assert.deepEqual(result[0].winning_numbers, [1, 7, 13, 25, 36, 49]);
  assert.equal(result[0].booster_ball, 8);
  assert.equal(result[2].draw_date, "2015-02-01");
});

test("Scraper: 2015 Teatime fixture removes duplicate dates", () => {
  const fixture = `
    <table>
      <tr><td>31-12-2015</td><td>04</td><td>11</td><td>19</td><td>22</td><td>33</td><td>41</td><td>06</td></tr>
      <tr><td>31-12-2015</td><td>04</td><td>11</td><td>19</td><td>22</td><td>33</td><td>41</td><td>06</td></tr>
      <tr><td>30-12-2015</td><td>04</td><td>11</td><td>19</td><td>22</td><td>33</td><td>41</td><td>06</td></tr>
    </table>`;
  const stats = createStats();
  const result = parseRecords(fixture, "teatime", 2015, stats);
  assert.equal(result.length, 2);
  assert.equal(stats.duplicatesRemoved, 1);
  assert.equal(stats.recordsRejected, 0);
});

test("Scraper: rejects malformed rows with insufficient numbers", () => {
  const html = `<tr><td>01/01/2015</td><td>01</td><td>07</td><td>13</td><td>25</td><td>36</td></tr>`;
  const stats = createStats();
  parseRecords(html, "lunchtime", 2015, stats);
  assert.equal(stats.recordsRejected, 1);
  assert.ok(stats.validationErrors[0].includes("expected 7 numbers"));
});

test("Scraper: rejects numbers outside 1-49 range", () => {
  const html = `<tr><td>01/01/2015</td><td>01</td><td>07</td><td>13</td><td>25</td><td>36</td><td>60</td><td>08</td></tr>`;
  const stats = createStats();
  parseRecords(html, "lunchtime", 2015, stats);
  assert.equal(stats.recordsRejected, 1);
  assert.ok(stats.validationErrors[0].includes("outside 1-49"));
});

test("Scraper: parses named month dates", () => {
  const html = `<div>Monday 1st January 2015 01 07 13 25 36 49 Booster 08</div>`;
  const stats = createStats();
  const result = parseRecords(html, "lunchtime", 2015, stats);
  assert.equal(result.length, 1);
  assert.equal(result[0].draw_date, "2015-01-01");
});

// ============================================
// ENGINE PRIMITIVE TESTS
// ============================================

function createMockDraw(date: string, drawType: "lunchtime" | "teatime", main: number[], booster: number): Uk49sDraw {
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

function createMockDraws(): Uk49sDraw[] {
  const draws: Uk49sDraw[] = [];
  for (let i = 0; i < 120; i++) {
    const date = `2024-${String(Math.floor(i / 28) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`;
    const s = (i % 44) + 1;
    const main = [s, s + 1, s + 2, s + 3, s + 4, s + 5];
    const booster = s >= 10 ? s - 5 : s + 10;
    draws.push(createMockDraw(date, i % 2 === 0 ? "lunchtime" : "teatime", main, booster));
  }
  return draws;
}

/** Converts stored draws to the engine's newest-first shape (test-local). */
function engineHistory(draws: Uk49sDraw[], drawType: "lunchtime" | "teatime"): EngineDraw[] {
  return draws
    .filter((draw) => draw.drawType === drawType)
    .sort((a, b) => a.drawDate.localeCompare(b.drawDate))
    .map((draw) => ({
      draw_date: draw.drawDate,
      draw_time: DRAW_TIMES[drawType],
      numbers: [
        draw.mainNumber1,
        draw.mainNumber2,
        draw.mainNumber3,
        draw.mainNumber4,
        draw.mainNumber5,
        draw.mainNumber6,
      ],
      bonus_numbers: [draw.boosterBall],
    }))
    .reverse();
}

test("Engine primitives: scoreNumbers returns a score for every number in range", () => {
  const history = engineHistory(createMockDraws(), "lunchtime");
  const stats = scoreNumbers(history, "numbers", DEFAULT_SCORING_WEIGHTS);

  assert.equal(stats.length, 49);
  for (const stat of stats) {
    assert.ok(stat.n >= 1 && stat.n <= 49);
    assert.ok(stat.score >= 0);
    assert.ok(stat.count >= 0);
  }
});

// ============================================
// DATA INTEGRITY TESTS
// ============================================

test("Data Integrity: drawToNumbers helper works correctly", () => {
  const draw = createMockDraw("2024-01-15", "lunchtime", [1, 7, 13, 25, 36, 41], 49);
  const result = drawToNumbers(draw);

  assert.deepEqual(result.main, [1, 7, 13, 25, 36, 41]);
  assert.equal(result.booster, 49);
});

test("Data Integrity: engine history keeps a single draw type and exposes 6 mains", () => {
  const history = engineHistory(createMockDraws(), "teatime");
  assert.ok(history.length > 0);
  for (const draw of history) {
    assert.equal(draw.numbers.length, 6);
    assert.equal(draw.bonus_numbers.length, 1);
    assert.ok(draw.numbers.every((n) => n >= 1 && n <= 49));
  }
});

test("Data Integrity: Booster Ball never appears in main numbers", () => {
  for (const draw of createMockDraws()) {
    const { main, booster } = drawToNumbers(draw);
    assert.ok(!main.includes(booster));
    assert.equal(main.length, 6);
    assert.equal(new Set(main).size, 6);
  }
});

test("Data Integrity: MIN_TRAIN guards short histories", () => {
  assert.equal(MIN_TRAIN, 20);
});

test("Data Integrity: a prediction line is 4 main numbers", () => {
  assert.equal(MAIN_COUNT, 4);
});

test("Data Integrity: a predicted main matching the drawn booster counts as a hit", () => {
  const actualMain = [6, 15, 20, 21, 32, 46];
  const actualBooster = 29;
  assert.equal(countMainHits([9, 14, 29, 49], actualMain, actualBooster), 1);
  assert.equal(countMainHits([9, 14, 28, 49], actualMain, actualBooster), 0);
  assert.equal(countMainHits([6, 29, 20, 49], actualMain, actualBooster), 3);
});

test("Data Integrity: the booster pick counts as a hit even when 0/4 main numbers hit", () => {
  const actualMain = [6, 15, 20, 21, 32, 46];
  const actualBooster = 29;
  assert.equal(isDrawnHit(29, actualMain, actualBooster), true);
  assert.equal(isDrawnHit(6, actualMain, actualBooster), true);
  assert.equal(isDrawnHit(18, actualMain, actualBooster), false);
  // 0 main hits + booster hit = 1 total hit
  const mainHits = countMainHits([9, 14, 28, 49], actualMain, actualBooster);
  const boosterHit = isDrawnHit(29, actualMain, actualBooster);
  assert.equal(mainHits + (boosterHit ? 1 : 0), 1);
});

test("Backtesting: every run scores hits under the unified 5-pick vs 7-ball rule", () => {
  const draws = createMockDraws();
  const report = runSuperHybridBacktest(draws);
  assert.ok(report.testedDraws > 0);

  let totalHits = 0;
  let fourHits = 0;
  const distribution = new Array<number>(6).fill(0);

  for (const run of report.runs) {
    const expectedMainHits = countMainHits(run.predicted, run.actual, run.actual_booster);
    const expectedBoosterHit = isDrawnHit(run.predicted_booster, run.actual, run.actual_booster);
    assert.equal(run.mainHits, expectedMainHits);
    assert.equal(run.boosterHit, expectedBoosterHit);

    const hits = run.mainHits + (run.boosterHit ? 1 : 0);
    assert.ok(hits >= 0 && hits <= 5);
    totalHits += hits;
    if (hits >= 4) fourHits += 1;
    distribution[hits] += 1;

    assert.ok(run.randomHits >= 0 && run.randomHits <= 4);
    assert.ok(run.frequencyHits >= 0 && run.frequencyHits <= 4);
  }

  const expectedAvg = Math.round((totalHits / report.testedDraws) * 1000) / 1000;
  assert.equal(report.overall.avgHits, expectedAvg);
  assert.equal(report.overall.fourHitCount, fourHits);
  assert.deepEqual(
    report.overall.hitDistribution.map((entry) => entry.lines),
    distribution,
  );
});

test("Walk-forward: OOS metrics match the unified backtest scoring on the same window", async () => {
  const draws = createMockDraws();
  const window = 24;
  const report = await runWalkForwardValidation(draws, { walkForwardWindow: window });
  const allAsc = sortChronological(toSessionDraws(draws));
  const oosSlice = allAsc.slice(allAsc.length - window);
  const direct = runSuperHybridBacktest(draws, {
    startDate: oosSlice[0]?.draw_date,
    endDate: oosSlice[oosSlice.length - 1]?.draw_date,
    extendedConfig: DEFAULT_EXTENDED_CONFIG,
  });

  assert.ok(report.oosMetrics.testedDraws > 0);
  assert.equal(report.oosMetrics.testedDraws, direct.testedDraws);
  assert.equal(report.oosMetrics.avgHits, direct.overall.avgHits);
  assert.equal(report.oosMetrics.fourHitCount, direct.overall.fourHitCount);
  assert.equal(report.oosMetrics.boosterRate, direct.overall.boosterRate);
  assert.deepEqual(report.oosMetrics.hitDistribution, direct.overall.hitDistribution);
});

console.log("All UK49s comprehensive tests loaded.");
