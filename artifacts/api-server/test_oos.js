// OOS Acceptance Test - Run walk-forward validation and report metrics
// This script runs the walk-forward validation and reports the out-of-sample metrics

import { db } from '@workspace/db';
import { uk49sDraws } from '@workspace/db/schema';
import { runWalkForwardValidation } from '@workspace/db/schema/superhybrid-engine';
import { getSuperHybridExtendedConfig } from './lib/superhybrid-service';

async function runOOSAcceptanceTest() {
  console.log('=== OOS Acceptance Test ===\n');
  
  try {
    // Get all draws from the database
    const draws = await db.select().from(uk49sDraws);
    console.log(`Total draws in database: ${draws.length}`);
    
    if (draws.length === 0) {
      console.error('ERROR: No draws found in database');
      return;
    }
    
    // Get the extended config
    const extendedConfig = await getSuperHybridExtendedConfig('lunchtime');
    console.log('Extended config loaded successfully');
    console.log(`  - Direction weights: LUNCH_TO_TEA and TEA_TO_LUNCH present: ${!!extendedConfig.directionWeights}`);
    console.log(`  - Flip-flop strength: ${extendedConfig.flipFlopStrength}`);
    console.log(`  - Enable flip-flop: ${extendedConfig.enableFlipFlop}`);
    
    // Run walk-forward validation
    console.log('\nRunning walk-forward validation...');
    const report = await runWalkForwardValidation(draws, {
      extendedConfig,
      maxTests: 608 // Use 608 tests per direction as per baseline
    });
    
    console.log('\n=== WALK-FORWARD VALIDATION REPORT ===');
    console.log(JSON.stringify(report, null, 2));
    
    // Extract and report OOS TEST metrics
    const oosMetrics = report.oosMetrics;
    const oosPhase = report.phases.find(p => p.name === 'OOS_TEST');
    
    console.log('\n=== OOS ACCEPTANCE TEST METRICS ===\n');
    console.log('Primary metrics (OOS test with frozen config):');
    console.log(`  Tested draws: ${oosMetrics.testedDraws}`);
    console.log(`  Avg hits per draw: ${oosMetrics.avgHits}`);
    console.log(`  Best hits in a single draw: ${oosMetrics.bestHits}`);
    console.log(`  4-hit rate: ${oosMetrics.fourHitRate}`);
    console.log(`  3+ hit rate (rate3Plus): ${oosMetrics.rate3Plus}`);
    console.log(`  2+ hit rate (rate2Plus): ${oosMetrics.rate2Plus}`);
    console.log(`  Zero-hit rate: ${oosMetrics.zeroHitRate}`);
    console.log(`  Booster rate: ${oosMetrics.boosterRate}`);
    console.log(`  Edge vs random: ${oosMetrics.edgeVsRandom}`);
    console.log(`  Edge vs frequency: ${oosMetrics.edgeVsFrequency}`);
    
    console.log('\nDirection breakdown:');
    console.log(`  LUNCH→TEA (overall direction metrics):`);
    console.log(`    Avg hits: ${report.bySession.lunchtime.avgHits}`);
    console.log(`    4-hit rate: ${report.bySession.lunchtime.fourHitRate}`);
    console.log(`    3+ rate: ${report.bySession.lunchtime.rate3Plus}`);
    console.log(`    2+ rate: ${report.bySession.lunchtime.rate2Plus}`);
    console.log(`    Zero-hit rate: ${report.bySession.lunchtime.zeroHitRate}`);
    
    console.log(`  TEA→LUNCH (overall direction metrics):`);
    console.log(`    Avg hits: ${report.bySession.teatime.avgHits}`);
    console.log(`    4-hit rate: ${report.bySession.teatime.fourHitRate}`);
    console.log(`    3+ rate: ${report.bySession.teatime.rate3Plus}`);
    console.log(`    2+ rate: ${report.bySession.teatime.rate2Plus}`);
    console.log(`    Zero-hit rate: ${report.bySession.teatime.zeroHitRate}`);
    
    if (oosPhase) {
      console.log('\nOOS phase details:');
      console.log(`  Period: ${oosPhase.startDate} to ${oosPhase.endDate}`);
      console.log(`  Tested draws: ${oosPhase.testedDraws}`);
      console.log(`  Optimization score: ${oosPhase.optimizationScore}`);
    }
    
    // Compare with baseline metrics
    console.log('\n=== COMPARISON WITH BASELINE ===\n');
    console.log('Baseline (from previous runs):');
    console.log('  LUNCH→TEA: avg 0.488, 4-hit 0%, 3-hit 0.5%, 2-hit 6.1%, 0-hit 58.2%');
    console.log('  TEA→LUNCH: avg 0.477, 4-hit 0%, 3-hit 0.2%, 2-hit 6.3%, 0-hit 58.9%');
    
    console.log('\nNew OOS results:');
    console.log(`  LUNCH→TEA avg hits: ${oosMetrics.avgHits.toFixed(3)} (baseline: 0.488)`);
    console.log(`  TEA→LUNCH avg hits: ${report.bySession.teatime.avgHits.toFixed(3)} (baseline: 0.477)`);
    console.log(`  LUNCH→TEA 4-hit: ${oosMetrics.fourHitRate}% (baseline: 0%)`);
    console.log(`  TEA→LUNCH 4-hit: ${report.bySession.teatime.fourHitRate}% (baseline: 0%)`);
    console.log(`  LUNCH→TEA 3+ rate: ${oosMetrics.rate3Plus}% (baseline: 0.5%)`);
    console.log(`  TEA→LUNCH 3+ rate: ${report.bySession.teatime.rate3Plus}% (baseline: 0.2%)`);
    console.log(`  LUNCH→TEA 2+ rate: ${oosMetrics.rate2Plus}% (baseline: 6.1%)`);
    console.log(`  TEA→LUNCH 2+ rate: ${report.bySession.teatime.rate2Plus}% (baseline: 6.3%)`);
    console.log(`  LUNCH→TEA zero-hit: ${oosMetrics.zeroHitRate}% (baseline: 58.2%)`);
    console.log(`  TEA→LUNCH zero-hit: ${report.bySession.teatime.zeroHitRate}% (baseline: 58.9%)`);
    
    // Check for chronology violations
    console.log('\n=== CHRONOLOGY VALIDATION ===\n');
    // We can check the runs in the report for chronology validity
    let validCount = 0;
    let totalCount = report.runs ? report.runs.length : 0;
    
    if (report.runs && totalCount > 0) {
      for (const run of report.runs) {
        const sourceTimestamp = `${run.source_date}T${run.source_session === "lunchtime" ? "12:30" : "17:49"}`;
        const targetTimestamp = `${run.target_date}T${run.target_session === "lunchtime" ? "12:30" : "17:49"}`;
        if (sourceTimestamp < targetTimestamp) {
          validCount++;
        }
      }
    }
    
    console.log(`Chronology validation: ${validCount}/${totalCount} runs valid`);
    if (validCount === totalCount && totalCount > 0) {
      console.log('✓ No chronology violations - all predictions use strictly prior data');
    } else if (totalCount > 0) {
      console.log(`✗ ${totalCount - validCount} chronology violations detected`);
    }
    
    console.log('\n=== TEST COMPLETE ===');
    
  } catch (error) {
    console.error('ERROR running OOS acceptance test:', error);
    throw error;
  }
}

runOOSAcceptanceTest().then(() => {
  process.exit(0);
}).catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});