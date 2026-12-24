/**
 * UK49s SuperHybrid API Routes
 *
 * SuperHybrid is a separate, selectable flip-flop strategy (see
 * `lib/db/src/schema/superhybrid-engine.ts`). These endpoints expose its
 * configuration, the single live flip-flop prediction (latest draw → opposite
 * session) and a flip-flop walk-forward backtest. Nothing here reads or writes
 * the active model or the existing backtest results, and the backtest never
 * inserts prediction records.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db } from "@workspace/db";
import {
  uk49sDraws,
  DEFAULT_SUPERHYBRID_WEIGHTS,
  SUPERHYBRID_WEIGHT_ORDER,
  SUPERHYBRID_VERSION,
  runSuperHybridBacktestAsync,
  runWalkForwardValidation,
  validateChronology,
  countChronologyViolations,
  countFutureDataLeaks,
  type DrawType,
  type SuperHybridWeights,
} from "@workspace/db/schema";
import { logger } from "../lib/logger";
import { requireAdmin } from "../lib/admin-auth";
import {
  getSuperHybridConfig,
  getSuperHybridExtendedConfig,
  getSuperHybridNextPrediction,
  getSuperHybridCoverage,
  getSuperHybridPerformance,
  getTailWeightSearch,
  generateFlipFlopPrediction,
  updateSuperHybridWeights,
  weightsForMode,
  liveWeightsLabel,
  runAblationBacktest,
  runWalkForwardValidation as runWalkForwardValidationService,
} from "../lib/superhybrid-service";
import {
  applyApprovedTuning,
  getLatestTuningRun,
  getSessionDroughtState,
  maybeAutoApplyOnDrought,
  runTuningEvaluation,
} from "../lib/tuning-service";

const router: IRouter = Router();

function parseDrawType(value: unknown): DrawType | null {
  return value === "lunchtime" || value === "teatime" ? value : null;
}

function resolveWeights(input: unknown): SuperHybridWeights {
  const source = (input ?? {}) as Partial<Record<keyof SuperHybridWeights, unknown>>;
  const weights = { ...DEFAULT_SUPERHYBRID_WEIGHTS };
  for (const key of SUPERHYBRID_WEIGHT_ORDER) {
    const value = source[key];
    if (value !== undefined && Number.isFinite(Number(value))) weights[key] = Number(value);
  }
  return weights;
}

// SuperHybrid configuration (own version + weights; never auto-optimised)
router.get("/config/:drawType", async (req: Request, res: Response) => {
  const drawType = parseDrawType(req.params.drawType);
  if (!drawType) {
    res.status(400).json({ error: "drawType must be 'lunchtime' or 'teatime'" });
    return;
  }

  try {
    const config = await getSuperHybridConfig(drawType);
    res.json({ success: true, config });
  } catch (error) {
    logger.error({ error, drawType }, "Failed to get SuperHybrid config");
    res.status(500).json({ success: false, error: "Failed to get SuperHybrid config" });
  }
});

// Extended SuperHybrid configuration: direction-specific weights, conditional
// flip-flop and the multi-objective optimization coefficients.
router.get("/config/extended/:drawType", async (req: Request, res: Response) => {
  const drawType = parseDrawType(req.params.drawType);
  if (!drawType) {
    res.status(400).json({ error: "drawType must be 'lunchtime' or 'teatime'" });
    return;
  }

  try {
    const config = await getSuperHybridExtendedConfig(drawType);
    res.json({ success: true, config: { version: SUPERHYBRID_VERSION, ...config } });
  } catch (error) {
    logger.error({ error, drawType }, "Failed to get extended SuperHybrid config");
    res.status(500).json({ success: false, error: "Failed to get extended SuperHybrid config" });
  }
});

// Admin-only: replace the live engine weights for both sessions (reversible).
router.put("/config", requireAdmin, async (req: Request, res: Response) => {
  const input = req.body?.weights;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    res.status(400).json({ error: "weights must be an object with all eight component weights" });
    return;
  }
  const weights = {} as SuperHybridWeights;
  for (const key of SUPERHYBRID_WEIGHT_ORDER) {
    const value = Number((input as Record<string, unknown>)[key]);
    if (!Number.isFinite(value) || value < 0) {
      res.status(400).json({ error: `weights.${key} must be a non-negative number` });
      return;
    }
    weights[key] = value;
  }
  if (SUPERHYBRID_WEIGHT_ORDER.every((key) => weights[key] === 0)) {
    res.status(400).json({ error: "At least one weight must be positive" });
    return;
  }

  try {
    const config = await updateSuperHybridWeights(weights);
    const outcome = await generateFlipFlopPrediction();
    res.json({ success: true, config, prediction: outcome });
  } catch (error) {
    logger.error({ error }, "SuperHybrid config update failed");
    res.status(500).json({ success: false, error: "SuperHybrid config update failed" });
  }
});

// The live flip-flop prediction: latest actual draw → opposite next draw.
// Idempotent — repeated calls without a new draw return the identical call.
router.get("/prediction", async (_req: Request, res: Response) => {
  try {
    const result = await getSuperHybridNextPrediction();
    if (!result.ok) {
      // A clear "no source / not enough history" state — not an error.
      res.json({ success: false, error: result.error });
      return;
    }
    res.json({ success: true, prediction: result.prediction });
  } catch (error) {
    logger.error({ error }, "Failed to build SuperHybrid prediction");
    res.status(500).json({ success: false, error: "Failed to build SuperHybrid prediction" });
  }
});

// Public: the same live target as N disjoint, spread-out lines.
router.get("/coverage", async (req: Request, res: Response) => {
  try {
    const requested = req.query.lines === undefined ? 5 : Number(req.query.lines);
    if (!Number.isFinite(requested)) {
      res.status(400).json({ error: "lines must be a number between 1 and 12" });
      return;
    }
    const result = await getSuperHybridCoverage(requested);
    if (!result.ok) {
      res.json({ success: false, error: result.error });
      return;
    }
    res.json({ success: true, coverage: result.coverage });
  } catch (error) {
    logger.error({ error }, "Failed to build SuperHybrid coverage");
    res.status(500).json({ success: false, error: "Failed to build SuperHybrid coverage" });
  }
});

// Public: walk-forward performance of the live engine (cached per dataset
// state). Dashboard pages combine these raw counts with chance expectations.
router.get("/performance", async (_req: Request, res: Response) => {
  try {
    const performance = await getSuperHybridPerformance();
    res.json({ success: true, performance });
  } catch (error) {
    logger.error({ error }, "Failed to build SuperHybrid performance report");
    res.status(500).json({ success: false, error: "Failed to build SuperHybrid performance report" });
  }
});

// Admin-only: 4-hit tail weight search (search on an older window, report the
// same candidates on a later held-out window). Diagnostic — writes nothing.
router.post("/tail-search", requireAdmin, async (_req: Request, res: Response) => {
  try {
    const report = await getTailWeightSearch();
    res.json({ success: true, report });
  } catch (error) {
    logger.error({ error }, "4-hit tail weight search failed");
    res.status(500).json({ success: false, error: "4-hit tail weight search failed" });
  }
});

// ---------------------------------------------------------------------------
// Strategy 2 auto-tuner (suggest-only; changes apply only on owner approval)
// ---------------------------------------------------------------------------

// Admin-only: latest stored evaluation run (null until the first one).
router.get("/tuning/latest", requireAdmin, async (_req: Request, res: Response) => {
  try {
    const run = await getLatestTuningRun();
    res.json({ success: true, run });
  } catch (error) {
    logger.error({ error }, "Failed to get latest tuning run");
    res.status(500).json({ success: false, error: "Failed to get latest tuning run" });
  }
});

// Admin-only: run the Strategy 2 evaluation now. Suggests only — the live
// config is never written here.
router.post("/tuning/evaluate", requireAdmin, async (_req: Request, res: Response) => {
  try {
    const run = await runTuningEvaluation();
    res.json({ success: true, run });
  } catch (error) {
    logger.error({ error }, "Strategy 2 tuning evaluation failed");
    res.status(500).json({ success: false, error: "Strategy 2 tuning evaluation failed" });
  }
});

// Admin-only: apply an evaluated candidate as the live call. This is the only
// place a tuning suggestion can change the engine config, and the approval is
// recorded on the evaluation row.
router.post("/tuning/approve", requireAdmin, async (req: Request, res: Response) => {
  const candidateId = typeof req.body?.candidateId === "string" ? req.body.candidateId : "";
  if (!candidateId) {
    res.status(400).json({ error: "candidateId is required" });
    return;
  }
  try {
    const { config, run } = await applyApprovedTuning(candidateId);
    res.json({ success: true, config, run });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Tuning approval failed";
    logger.error({ error, candidateId }, "Strategy 2 tuning approval failed");
    res.status(400).json({ success: false, error: message });
  }
});

// Admin-only: run the auto-drought check now. Reports (and possibly applies)
// the cold-streak switch; the worker does the same every draw check when
// TUNING_AUTO_APPLY=true is set in its environment.
router.post("/tuning/auto-apply/check", requireAdmin, async (_req: Request, res: Response) => {
  try {
    const result = await maybeAutoApplyOnDrought();
    const [lunch, tea] = await Promise.all([
      getSessionDroughtState("lunchtime"),
      getSessionDroughtState("teatime"),
    ]);
    res.json({ success: true, ...result, drought: { lunchtime: lunch, teatime: tea } });
  } catch (error) {
    logger.error({ error }, "Auto-drought check failed");
    res.status(500).json({ success: false, error: "Auto-drought check failed" });
  }
});

// Flip-flop walk-forward backtest (admin). Baselines share the same sample.
router.post("/backtest", requireAdmin, async (req: Request, res: Response) => {
  const drawType = req.body?.drawType == null ? null : parseDrawType(req.body.drawType);
  if (req.body?.drawType != null && !drawType) {
    res.status(400).json({ error: "drawType must be 'lunchtime', 'teatime' or omitted" });
    return;
  }

  const startDate = typeof req.body?.startDate === "string" ? req.body.startDate : undefined;
  const endDate = typeof req.body?.endDate === "string" ? req.body.endDate : undefined;
  const maxTests = Number(req.body?.maxTests) > 0 ? Math.min(Number(req.body.maxTests), 2000) : undefined;

  try {
    const draws = await db.select().from(uk49sDraws);
    if (draws.length === 0) {
      res.status(400).json({ error: "No draws are recorded yet." });
      return;
    }

    // The backtest replays the live model by default (same config the live
    // prediction uses); explicit weights in the request still override it for
    // experiments.
    const config = await getSuperHybridConfig(drawType ?? "lunchtime");
    const weightsRequested =
      req.body?.weights != null &&
      SUPERHYBRID_WEIGHT_ORDER.some((key) => req.body.weights[key] !== undefined);
    const weights = weightsRequested ? resolveWeights(req.body.weights) : weightsForMode(config);

    const report = await runSuperHybridBacktestAsync(draws, {
      weights,
      only: drawType,
      startDate,
      endDate,
      maxTests,
    });

    const meta = {
      strategy: report.strategy,
      version: config.version,
      modelConfigId: config.id,
      lookback: config.lookback,
      mode: config.mode,
      weights: weightsForMode(config),
      liveLabel:
        liveWeightsLabel(weightsForMode(config)) ??
        (config.mode === "ensemble" ? "Ensemble (Strategy 2)" : "Variant weights"),
      targetSession: drawType ?? "both",
      sourceSession: drawType ? (drawType === "lunchtime" ? "teatime" : "lunchtime") : "opposite",
    };

    // No valid flip-flop step in the window: return a clean zero report rather
    // than fabricating or inserting any prediction record.
    if (report.testedDraws === 0) {
      res.json({
        success: true,
        model: meta,
        report: { ...report, runs: [] },
        message:
          "No flip-flop steps could be resolved for this window (each step needs a latest draw whose opposite-session successor is also recorded, plus at least 20 earlier draws).",
        warning:
          "SuperHybrid results are out-of-sample walk-forward validation. Past performance does not guarantee future results. Lottery outcomes are random.",
      });
      return;
    }

    res.json({
      success: true,
      model: meta,
      // Keep the payload bounded — every metric above is already aggregated, and
      // the UI only shows the most recent rows.
      report: { ...report, runs: report.runs.slice(-200) },
      warning:
        "SuperHybrid results are out-of-sample walk-forward validation. Past performance does not guarantee future results. Lottery outcomes are random.",
    });
  } catch (error) {
    logger.error({ error }, "SuperHybrid backtest failed");
    res.status(500).json({ success: false, error: error instanceof Error ? error.message : "SuperHybrid backtest failed" });
  }
});

// Admin-only: get the latest SuperHybrid backtest for a session
router.post("/backtest/latest/:drawType", requireAdmin, async (req: Request, res: Response) => {
  const drawType = parseDrawType(req.params.drawType);
  if (!drawType) {
    res.status(400).json({ error: "drawType must be 'lunchtime' or 'teatime'" });
    return;
  }

  try {
    const draws = await db.select().from(uk49sDraws);
    if (draws.length === 0) {
      res.json({ success: true, backtest: null });
      return;
    }

    const config = await getSuperHybridConfig(drawType);
    const report = await runSuperHybridBacktestAsync(draws, {
      only: drawType,
      weights: weightsForMode(config),
    });

    if (report.testedDraws === 0) {
      res.json({ success: true, backtest: null });
      return;
    }

    const backtest = {
      id: 0,
      drawType,
      completedAt: new Date().toISOString(),
      testPeriod: {
        startDate: report.runs[0]?.target_date ?? "",
        endDate: report.runs[report.runs.length - 1]?.target_date ?? "",
      },
      totalPredictions: report.testedDraws,
      avgHits: report.overall.avgHits,
      bestHits: report.overall.bestHits,
      fourHitRate: report.overall.fourHitRate,
      boosterRate: report.overall.boosterRate,
      randomBaseline: report.overall.randomAvgHits,
      hitDistribution: report.overall.hitDistribution,
    };

    res.json({ success: true, backtest });
  } catch (error) {
    logger.error({ error, drawType }, "Failed to get latest SuperHybrid backtest");
    res.status(500).json({ success: false, error: "Failed to get latest SuperHybrid backtest" });
  }
});

// Admin-only: get SuperHybrid backtest history for a session
router.post("/backtest/history/:drawType", requireAdmin, async (req: Request, res: Response) => {
  const drawType = parseDrawType(req.params.drawType);
  if (!drawType) {
    res.status(400).json({ error: "drawType must be 'lunchtime' or 'teatime'" });
    return;
  }

  const limit = Number(req.query?.limit) > 0 ? Math.min(Number(req.query.limit), 100) : 50;

  try {
    const draws = await db.select().from(uk49sDraws);
    if (draws.length === 0) {
      res.json({ success: true, backtests: [] });
      return;
    }

    const config = await getSuperHybridConfig(drawType);
    const report = await runSuperHybridBacktestAsync(draws, {
      only: drawType,
      maxTests: limit,
      weights: weightsForMode(config),
    });

    const backtests = report.runs.map((run, idx) => {
      const totalHits = run.mainHits + (run.boosterHit ? 1 : 0);
      return {
        id: idx + 1,
        drawType,
        completedAt: new Date().toISOString(),
        testPeriod: { startDate: run.target_date, endDate: run.target_date },
        totalPredictions: 1,
        avgHits: totalHits,
        bestHits: totalHits,
        fourHitRate: totalHits >= 4 ? 1 : 0,
        randomBaseline: run.randomHits + (run.randomBoosterHit ? 1 : 0),
      };
    });

    res.json({ success: true, backtests });
  } catch (error) {
    logger.error({ error, drawType }, "Failed to get SuperHybrid backtest history");
    res.status(500).json({ success: false, error: "Failed to get SuperHybrid backtest history" });
  }
});

// Admin-only: run component ablation backtest
router.post("/ablation", requireAdmin, async (req: Request, res: Response) => {
  const drawType = req.body?.drawType == null ? null : parseDrawType(req.body.drawType);
  if (req.body?.drawType != null && !drawType) {
    res.status(400).json({ error: "drawType must be 'lunchtime', 'teatime' or omitted" });
    return;
  }

  const startDate = typeof req.body?.startDate === "string" ? req.body.startDate : undefined;
  const endDate = typeof req.body?.endDate === "string" ? req.body.endDate : undefined;
  const maxTests = Number(req.body?.maxTests) > 0 ? Math.min(Number(req.body.maxTests), 2000) : undefined;

  try {
    const draws = await db.select().from(uk49sDraws);
    if (draws.length === 0) {
      res.status(400).json({ error: "No draws are recorded yet." });
      return;
    }

    const report = await runAblationBacktest(draws, {
      weights: resolveWeights(req.body?.weights),
      only: drawType,
      startDate,
      endDate,
      maxTests,
    });

    res.json({ success: true, report });
  } catch (error) {
    logger.error({ error }, "SuperHybrid ablation backtest failed");
    res.status(500).json({ success: false, error: "SuperHybrid ablation backtest failed" });
  }
});

// Admin-only: run walk-forward validation
router.post("/walk-forward", requireAdmin, async (req: Request, res: Response) => {
  const drawType = req.body?.drawType == null ? null : parseDrawType(req.body.drawType);
  if (req.body?.drawType != null && !drawType) {
    res.status(400).json({ error: "drawType must be 'lunchtime', 'teatime' or omitted" });
    return;
  }

  const startDate = typeof req.body?.startDate === "string" ? req.body.startDate : undefined;
  const endDate = typeof req.body?.endDate === "string" ? req.body.endDate : undefined;
  const maxTests = Number(req.body?.maxTests) > 0 ? Math.min(Number(req.body.maxTests), 2000) : undefined;
  const walkForwardWindow = Number(req.body?.walkForwardWindow) > 0 ? Math.min(Number(req.body.walkForwardWindow), 2000) : undefined;

  try {
    const draws = await db.select().from(uk49sDraws);
    if (draws.length === 0) {
      res.status(400).json({ error: "No draws are recorded yet." });
      return;
    }

    const extendedConfig = await getSuperHybridExtendedConfig(drawType ?? "lunchtime");
    const report = await runWalkForwardValidationService(draws, {
      weights: resolveWeights(req.body?.weights),
      only: drawType,
      startDate,
      endDate,
      maxTests,
      walkForwardWindow,
      extendedConfig,
    });

    res.json({ success: true, report });
  } catch (error) {
    logger.error({ error }, "SuperHybrid walk-forward validation failed");
    res.status(500).json({ success: false, error: "SuperHybrid walk-forward validation failed" });
  }
});

// Admin-only: get component diagnostics (OOS impact from ablation)
router.post("/diagnostics", requireAdmin, async (req: Request, res: Response) => {
  const drawType = req.body?.drawType == null ? null : parseDrawType(req.body.drawType);
  if (req.body?.drawType != null && !drawType) {
    res.status(400).json({ error: "drawType must be 'lunchtime' or 'teatime' or omitted" });
    return;
  }

  try {
    const draws = await db.select().from(uk49sDraws);
    if (draws.length === 0) {
      res.status(400).json({ error: "No draws are recorded yet." });
      return;
    }

    const ablation = await runAblationBacktest(draws, { only: drawType, maxTests: 608 });

    // Build component effectiveness from ablation results
    const componentImpact = SUPERHYBRID_WEIGHT_ORDER.map((component) => {
      const configsWithComponent = ablation.configs.filter((c) => c.enabled.includes(component));
      const configsWithoutComponent = ablation.configs.filter((c) => !c.enabled.includes(component));

      const avgWith = configsWithComponent.length
        ? configsWithComponent.reduce((sum, c) => sum + c.metrics.avgHits, 0) / configsWithComponent.length
        : 0;
      const avgWithout = configsWithoutComponent.length
        ? configsWithoutComponent.reduce((sum, c) => sum + c.metrics.avgHits, 0) / configsWithoutComponent.length
        : 0;

      return {
        component,
        avgContribution: Math.round(avgWith * 1000) / 1000,
        oosImpact: Math.round((avgWith - avgWithout) * 1000) / 1000,
      };
    });

    res.json({ success: true, diagnostics: { componentImpact, ablation } });
  } catch (error) {
    logger.error({ error }, "SuperHybrid diagnostics failed");
    res.status(500).json({ success: false, error: "SuperHybrid diagnostics failed" });
  }
});

// Admin-only: run OOS acceptance test (walk-forward validation) and return metrics
router.get(
  "/acceptance-test",
  requireAdmin,
  async (_req: Request, res: Response) => {
    try {
      const draws = await db.select().from(uk49sDraws);
      if (draws.length === 0) {
        res.status(400).json({ error: "No draws are recorded yet." });
        return;
      }

      // Get extended config for lunchtime (should be same for both)
      const extendedConfig = await getSuperHybridExtendedConfig("lunchtime");
      
      // Run walk-forward validation with 608 max tests (matching baseline)
            // and default walkForwardWindow of 240 draws
            const report = await runWalkForwardValidationService(draws, {
              extendedConfig,
              maxTests: 608,
              walkForwardWindow: 240,
            });

      // Extract key metrics for acceptance test
      const oosMetrics = report.oosMetrics;
      const lunchMetrics = report.bySession.lunchtime;
      const teaMetrics = report.bySession.teatime;
      
      // Check chronology validity
      const violationCount = countChronologyViolations(report.runs);

      res.json({
        success: true,
        acceptanceTest: {
          testedDraws: oosMetrics.testedDraws,
          avgHits: oosMetrics.avgHits,
          bestHits: oosMetrics.bestHits,
          fourHitRate: oosMetrics.fourHitRate,
          boosterRate: oosMetrics.boosterRate,
          randomAvgHits: oosMetrics.randomAvgHits,
          frequencyAvgHits: oosMetrics.frequencyAvgHits,
          randomBoosterRate: oosMetrics.randomBoosterRate,
          frequencyBoosterRate: oosMetrics.frequencyBoosterRate,
          edgeVsRandom: oosMetrics.edgeVsRandom,
          edgeVsFrequency: oosMetrics.edgeVsFrequency,
          hitDistribution: oosMetrics.hitDistribution,
          rate2Plus: oosMetrics.rate2Plus,
          rate3Plus: oosMetrics.rate3Plus,
          zeroHitRate: oosMetrics.zeroHitRate,
          // Multi-objective optimization score
          optimizationScore: report.oosOptimizationScore,
          // Session breakdown
          lunchToTea: {
            avgHits: lunchMetrics.avgHits,
            fourHitRate: lunchMetrics.fourHitRate,
            boosterRate: lunchMetrics.boosterRate,
            rate2Plus: lunchMetrics.rate2Plus,
            rate3Plus: lunchMetrics.rate3Plus,
            zeroHitRate: lunchMetrics.zeroHitRate,
          },
          teaToLunch: {
            avgHits: teaMetrics.avgHits,
            fourHitRate: teaMetrics.fourHitRate,
            boosterRate: teaMetrics.boosterRate,
            rate2Plus: teaMetrics.rate2Plus,
            rate3Plus: teaMetrics.rate3Plus,
            zeroHitRate: teaMetrics.zeroHitRate,
          },
          // Chronology and data integrity
          chronologyValid: report.chronologyViolations === 0,
          chronologyViolations: report.chronologyViolations,
          futureDataLeaks: report.futureDataLeaks,
          totalTests: report.runs.length,
        },
        // Configuration provenance for reproducibility
                configuration: {
                  frozenWeights: report.frozenConfig.weights,
                  directionWeights: report.frozenConfig.directionWeights,
                  flipFlopStrength: report.frozenConfig.flipFlopStrength,
                  enableFlipFlop: report.frozenConfig.enableFlipFlop,
                  optimizationObjective: report.frozenConfig.optimizationScore,
                  validationScore: report.validationScore,
                  isFrozen: report.phases.find(p => p.name === "FREEZE")?.isFreeze ?? false,
                },
                // Walk-forward window used
                walkForwardWindow: 240,
        // Full report for debugging
        fullReport: {
          strategy: report.strategy,
          version: report.version,
          testedDraws: report.oosMetrics.testedDraws,
          phases: report.phases.map(p => ({
            name: p.name,
            startDate: p.startDate,
            endDate: p.endDate,
            testedDraws: p.testedDraws,
            optimizationScore: p.optimizationScore,
            isFreeze: p.isFreeze,
            metrics: {
              avgHits: p.metrics.avgHits,
              fourHitRate: p.metrics.fourHitRate,
              rate2Plus: p.metrics.rate2Plus,
              rate3Plus: p.metrics.rate3Plus,
              zeroHitRate: p.metrics.zeroHitRate,
            }
          })),
          frozenConfig: {
            version: SUPERHYBRID_VERSION,
            weights: report.frozenConfig.weights,
            directionWeights: report.frozenConfig.directionWeights,
            flipFlopStrength: report.frozenConfig.flipFlopStrength,
            enableFlipFlop: report.frozenConfig.enableFlipFlop,
            optimizationScore: report.frozenConfig.optimizationScore,
          }
        }
      });
    } catch (error) {
      logger.error({ error }, "OOS acceptance test failed");
      res.status(500).json({ success: false, error: error instanceof Error ? error.message : "OOS acceptance test failed" });
    }
  }
);

export default router;