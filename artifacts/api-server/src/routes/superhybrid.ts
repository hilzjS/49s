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
  runAblationBacktest,
  runWalkForwardValidation as runWalkForwardValidationService,
} from "../lib/superhybrid-service";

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

    const report = await runSuperHybridBacktestAsync(draws, {
      weights: resolveWeights(req.body?.weights),
      only: drawType,
      startDate,
      endDate,
      maxTests,
    });

    const config = await getSuperHybridConfig(drawType ?? "lunchtime");
    const meta = {
      strategy: report.strategy,
      version: config.version,
      modelConfigId: config.id,
      lookback: config.lookback,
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

    const report = await runSuperHybridBacktestAsync(draws, { only: drawType, maxTests: 1 });

    if (report.testedDraws === 0) {
      res.json({ success: true, backtest: null });
      return;
    }

    const backtest = {
      id: 0,
      drawType,
      completedAt: new Date().toISOString(),
      testPeriod: { startDate: report.runs[0]?.target_date ?? "", endDate: report.runs[0]?.target_date ?? "" },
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

    const report = await runSuperHybridBacktestAsync(draws, { only: drawType, maxTests: limit });

    const backtests = report.runs.map((run, idx) => ({
      id: idx + 1,
      drawType,
      completedAt: new Date().toISOString(),
      testPeriod: { startDate: run.target_date, endDate: run.target_date },
      totalPredictions: 1,
      avgHits: run.mainHits,
      bestHits: run.mainHits,
      fourHitRate: run.mainHits >= 4 ? 1 : 0,
      randomBaseline: run.randomHits,
    }));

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
            version: report.frozenConfig.version,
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