import type { ChanceMetrics } from '@/lib/stats';
import { compareToChance, formatInterval, formatProbability } from '@/lib/stats';
import { Badge, ProgressBar } from '@/components/ui';

/**
 * Honest performance panel: observed walk-forward metrics next to the
 * pure-chance distribution, with 95% confidence intervals. Works on any
 * set of chance metrics (overall, per-session, or tail-search results).
 */
export function ChancePanel({
  metrics,
  compact = false,
  showNote = true,
}: {
  metrics: ChanceMetrics | null | undefined;
  compact?: boolean;
  showNote?: boolean;
}) {
  const cmp = compareToChance(metrics);
  if (!cmp) return null;
  const { chance } = cmp;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={cmp.consistentWithChance ? 'mint' : 'coral'}>
          {cmp.consistentWithChance ? 'Consistent with chance' : 'Outside 95% chance range'}
        </Badge>
        <span className="mono text-[11.5px] text-[var(--text-3)]">
          z = {cmp.zScore >= 0 ? '+' : ''}
          {cmp.zScore.toFixed(2)} · {cmp.testedDraws} walk-forward draws
        </span>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="card-2 p-3">
          <p className="eyebrow">Observed avg hits (incl. booster)</p>
          <p className="stat-value-sm mt-1">{cmp.avgHits.toFixed(3)}</p>
          <p className="mt-1 text-[11.5px] text-[var(--text-3)]">
            95% CI {cmp.avgHitsCi95[0].toFixed(3)}–{cmp.avgHitsCi95[1].toFixed(3)}
          </p>
        </div>
        <div className="card-2 p-3">
          <p className="eyebrow">Expected by chance</p>
          <p className="stat-value-sm mt-1 text-[var(--text-2)]">{cmp.chanceAvgHits.toFixed(3)}</p>
          <p className="mt-1 text-[11.5px] text-[var(--text-3)]">
            95% range {cmp.chanceAvgHitsBand95[0].toFixed(3)}–{cmp.chanceAvgHitsBand95[1].toFixed(3)}
          </p>
        </div>
        <div className="card-2 p-3">
          <p className="eyebrow">Edge vs chance</p>
          <p className="stat-value-sm mt-1">
            {cmp.edgeVsChance >= 0 ? '+' : ''}
            {cmp.edgeVsChance.toFixed(3)}
          </p>
          <p className="mt-1 text-[11.5px] text-[var(--text-3)]">hits per line</p>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Outcome</th>
              <th>Observed (95% CI)</th>
              <th>Chance</th>
              <th>Counts</th>
            </tr>
          </thead>
          <tbody>
            {cmp.rates.map((rate) => (
              <tr key={rate.key}>
                <td className="strong">{rate.label}</td>
                <td className="mono whitespace-nowrap">
                  {formatProbability(rate.observed)}{' '}
                  <span className="text-[var(--text-3)]">({formatInterval(rate.ci95)})</span>
                </td>
                <td className="mono text-[var(--text-2)]">{formatProbability(rate.chance)}</td>
                <td className="mono text-[var(--text-3)]">
                  {rate.successes} / {rate.trials}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {!compact ? (
        <div className="space-y-2">
          <p className="eyebrow">Hit distribution (incl. booster)</p>
          {[...cmp.hits].reverse().map((bucket) => (
            <div key={bucket.hits} className="flex items-center gap-3">
              <span className="mono w-14 shrink-0 text-[11.5px] text-[var(--text-3)]">{bucket.hits} hits</span>
              <div className="flex-1">
                <ProgressBar value={bucket.observed * 100} tone={bucket.hits >= 3 ? 'mint' : 'gold'} />
              </div>
              <span className="mono w-64 shrink-0 text-right text-[11px] text-[var(--text-2)]">
                {formatProbability(bucket.observed)}{' '}
                <span className="text-[var(--text-3)]">
                  (CI {formatInterval(bucket.ci95)})
                </span>{' '}
                · chance {formatProbability(bucket.chance)}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {showNote ? (
        <p className="text-[11.5px] leading-relaxed text-[var(--text-3)]">
          A line picks {chance.lineSize} main numbers plus a booster; {chance.drawnMain} main numbers and a booster
          are drawn. Every predicted pick — the 4 main numbers and the booster — counts as a hit when it matches any
          of the draw's 7 balls (6 main + booster), even if only the booster hits. On pure chance each line
          averages {chance.expectedAvgHits.toFixed(3)} hits, {formatProbability(chance.zeroHitRate)} of lines match
          none and 4+ hits happens about 1 in {(1 / chance.fourHitRate).toLocaleString('en-GB', { maximumFractionDigits: 0 })} times.{' '}
          “Consistent with chance” means the observed average sits inside the 95% range expected from random draws
          (|z| ≤ 1.96) — it does not indicate skill.
        </p>
      ) : null}
    </div>
  );
}
