const { db } = require('@workspace/db');
const { uk49sDraws } = require('@workspace/db/schema');
const { runWalkForwardValidation } = require('@workspace/db/schema/superhybrid-engine');
const { getSuperHybridExtendedConfig } = require('./lib/superhybrid-service');

async function runOOSAcceptanceTest() {
  try {
    // Get all draws
    const draws = await db.select().from(uk49sDraws);
    console.log(`Total draws: ${draws.length}`);
    
    if (draws.length === 0) {
      console.error('No draws found');
      return;
    }
    
    // Get extended config for lunchtime (should be same for both directions)
    const extendedConfig = await getSuperHybridExtendedConfig('lunchtime');
    console.log('Using extended config:', JSON.stringify(extendedConfig, null, 2));
    
    // Run walk-forward validation
    const report = await runWalkForwardValidation(draws, {
      extendedConfig
    });
    
    console.log('\n=== WALK-FORWARD VALIDATION REPORT ===');
    console.log(JSON.stringify(report, null, 2));
    
    // Extract OOS test results
    const oosMetrics = report.oosMetrics;
    console.log('\n=== OOS TEST METRICS ===');
    console.log(`Tested draws: ${oosMetrics.testedDraws}`);
    console.log(`Avg hits: ${oosMetrics.avgHits}`);
    console.log(`Best hits: ${oosMetrics.bestHits}`);
    console.log(`4-hit count: ${oosMetrics.fourHitCount}`);
    console.log(`4-hit rate: ${oosMetrics.fourHitRate}`);
    console.log(`Booster rate: ${oosMetrics.boosterRate}`);
    console.log(`Random avg hits: ${oosMetrics.randomAvgHits}`);
    console.log(`Frequency avg hits: ${oosMetrics.frequencyAvgHits}`);
    console.log(`Random booster rate: ${oosMetrics.randomBoosterRate}`);
    console.log(`Frequency booster rate: ${oosMetrics.frequencyBoosterRate}`);
    console.log(`Edge vs random: ${oosMetrics.edgeVsRandom}`);
    console.log(`Edge vs frequency: ${oosMetrics.edgeVsFrequency}`);
    console.log(`2+ hit rate: ${oosMetrics.rate2Plus}`);
    console.log(`3+ hit rate: ${oosMetrics.rate3Plus}`);
    console.log(`Zero-hit rate: ${oosMetrics.zeroHitRate}`);
    
    // Also get direction-specific metrics if available
    if (report.phases && report.phases.length > 0) {
      const oosPhase = report.phases.find(p => p.name === 'OOS_TEST');
      if (oosPhase) {
        console.log('\n=== OOS PHASE DETAILS ===');
        console.log(`Period: ${oosPhase.startDate} to ${oosPhase.endDate}`);
        console.log(`Tested draws: ${oosPhase.testedDraws}`);
        console.log(`Optimization score: ${oosPhase.optimizationScore}`);
      }
    }
    
    return report;
  } catch (error) {
    console.error('Error running OOS acceptance test:', error);
    throw error;
  }
}

runOOSAcceptanceTest().then(() => {
  console.log('\nOOS acceptance test completed');
  process.exit(0);
}).catch(err => {
  console.error('\nOOS acceptance test failed:', err);
  process.exit(1);
});