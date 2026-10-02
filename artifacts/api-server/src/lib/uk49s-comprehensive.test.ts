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
  DEFAULT_SCORING_WEIGHTS,
  DRAW_TIMES,
  MAIN_COUNT,
  MIN_TRAIN,
  drawToNumbers,
  scoreNumbers,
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

console.log("All UK49s comprehensive tests loaded.");
