import { useMemo, useState } from 'react';
import { History as HistoryIcon } from 'lucide-react';
import { api, type DrawType } from '@/lib/api';
import { useAsync, formatDate } from '@/lib/useAsync';
import { TWO_PLUS_BONUS_CHANCE, formatSmallRate } from '@/lib/stats';
import {
  Badge,
  Balls,
  Card,
  EmptyState,
  ErrorState,
  PanelHeader,
  Spinner,
  StatCard,
  Tabs,
  percent,
} from '@/components/ui';

type SessionFilter = DrawType | 'all';

export default function History() {
  const [session, setSession] = useState<SessionFilter>('all');
  const data = useAsync(async () => {
    if (session !== 'all') return api.getPredictionHistory(session, 100);
    const [lunch, tea] = await Promise.all([
      api.getPredictionHistory('lunchtime', 100),
      api.getPredictionHistory('teatime', 100),
    ]);
    const predictions = [...lunch.predictions, ...tea.predictions].sort((a, b) => {
      const byDate = b.predictionDate.localeCompare(a.predictionDate);
      if (byDate !== 0) return byDate;
      const byCreated = b.createdAt.localeCompare(a.createdAt);
      if (byCreated !== 0) return byCreated;
      return b.id - a.id;
    });
    return { ...lunch, count: predictions.length, predictions };
  }, [session]);

  const predictions = data.data?.predictions ?? [];
  const resolved = useMemo(() => predictions.filter((p) => p.mainHits != null), [predictions]);
  // Hits include the booster: every pick (4 main + booster) counts vs all 7 drawn balls.
  const hitsOf = (p: { mainHits: number | null; boosterHit: boolean | null }) =>
    (p.mainHits ?? 0) + (p.boosterHit ? 1 : 0);
  const avgHits = resolved.length
    ? resolved.reduce((sum, p) => sum + hitsOf(p), 0) / resolved.length
    : null;
  const fourHitCount = resolved.filter((p) => hitsOf(p) >= 4).length;
  const boosterHits = resolved.filter((p) => p.boosterHit).length;
  const derivedLines = predictions.filter((p) => p.twoPlusBonus);
  const resolvedDerived = derivedLines.filter((p) => p.twoPlusBonus?.hit != null);
  const twoPlusBonusHits = resolvedDerived.filter((p) => p.twoPlusBonus?.hit === true).length;
  const twoPlusBonusRate = resolvedDerived.length ? twoPlusBonusHits / resolvedDerived.length : null;

  const label = session === 'all' ? 'All sessions' : session === 'lunchtime' ? 'Lunchtime' : 'Teatime';
  const scopeHint = session === 'all' ? 'Lunchtime + Teatime' : `${label} session`;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="eyebrow">Record</p>
          <h1 className="mt-1.5 text-[26px] font-semibold tracking-[-0.02em]">Prediction History</h1>
          <p className="mt-1 text-[13px] text-[var(--text-3)]">
            Every prediction, matched to its draw result.
          </p>
        </div>
        <Tabs
          items={[
            { value: 'all', label: 'All sessions' },
            { value: 'lunchtime', label: 'Lunchtime' },
            { value: 'teatime', label: 'Teatime' },
          ]}
          value={session}
          onChange={(value) => setSession(value as SessionFilter)}
        />
      </div>

      {data.data?.statsSince ? (
        <div className="rounded-lg border border-[var(--line)] bg-[var(--surface-2)] px-4 py-3 text-[12px] text-[var(--text-2)]">
          Statistics count only predictions from the current model, applied {formatDate(data.data.statsSince)}. Earlier
          predictions are kept but no longer counted.
        </div>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Predictions" value={predictions.length} hint={scopeHint} tone="sky" />
        <StatCard label="Avg hits (incl. booster)" value={avgHits != null ? avgHits.toFixed(2) : '—'} hint={`${resolved.length} resolved`} tone="mint" />
        <StatCard label="4+ hit rate" value={resolved.length ? percent(fourHitCount / resolved.length) : '—'} hint={`${fourHitCount} incl. booster`} tone="gold" />
        <StatCard label="Booster hits" value={resolved.length ? percent(boosterHits / resolved.length) : '—'} hint={`${boosterHits} hits`} tone="violet" />
      </div>

      <Card>
        <PanelHeader
          title="2+Bonus line (derived)"
          subtitle="Top 2 engine-scored mains + the same booster — tracked separately from the official 4+1 prediction"
        />
        <div className="space-y-4 px-5 py-5">
          <div className="grid gap-4 sm:grid-cols-3">
            <div>
              <p className="eyebrow">Resolved derived lines</p>
              <p className="stat-value-sm mt-1">{resolvedDerived.length}</p>
            </div>
            <div>
              <p className="eyebrow">Strict 2+Bonus hits</p>
              <p className="stat-value-sm mt-1">
                {twoPlusBonusHits}{' '}
                <span className="text-[12px] font-normal text-[var(--text-3)]">
                  {twoPlusBonusRate != null ? `(${formatSmallRate(twoPlusBonusRate)})` : '—'}
                </span>
              </p>
            </div>
            <div>
              <p className="eyebrow">Chance baseline</p>
              <p className="stat-value-sm mt-1 text-[var(--text-2)]">
                1 in {TWO_PLUS_BONUS_CHANCE.oneIn.toLocaleString('en-GB', { maximumFractionDigits: 1 })}
              </p>
              <p className="mt-1 text-[11px] text-[var(--text-3)]">
                {formatSmallRate(TWO_PLUS_BONUS_CHANCE.probability)} per line
              </p>
            </div>
          </div>
          <p className="text-[11.5px] leading-relaxed text-[var(--text-3)]">
            A transparent derived view of the existing engine output — not an extra prediction, and not a guarantee. A
            strict hit requires both chosen mains among the draw&apos;s 6 main numbers and the exact booster. A single
            2-main + exact-booster line has a chance of about 1 in 3,685 per draw, so small samples usually show zero
            hits.
          </p>
        </div>
      </Card>

      <Card className="overflow-hidden">
        <PanelHeader
          title={`${label} predictions`}
          subtitle="Most recent first"
          right={<HistoryIcon size={16} className="text-[var(--text-3)]" />}
        />

        {data.loading ? (
          <Spinner label="Loading history…" />
        ) : data.error ? (
          <ErrorState message={data.error} onRetry={data.reload} />
        ) : predictions.length === 0 ? (
          <EmptyState
            icon={<HistoryIcon size={20} />}
            title="No predictions recorded yet"
            description="Once predictions are generated, their results and hit statistics appear here."
          />
        ) : (
          <>
            <div className="hidden overflow-x-auto md:block">
              <table className="table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Session</th>
                    <th>Prediction</th>
                    <th>2+Bonus (derived)</th>
                    <th>Result</th>
                    <th>Hits</th>
                  </tr>
                </thead>
                <tbody>
                  {predictions.map((p) => (
                    <tr key={p.id}>
                      <td className="strong">{formatDate(p.predictionDate)}</td>
                      <td>
                        <Badge tone={p.drawType === 'lunchtime' ? 'gold' : 'sky'}>
                          {p.drawType === 'lunchtime' ? 'Lunchtime' : 'Teatime'}
                        </Badge>
                      </td>
                      <td>
                        <Balls main={p.predictedMain} booster={p.predictedBooster} size="sm" />
                      </td>
                      <td>
                        {p.twoPlusBonus ? (
                          <div className="space-y-1.5">
                            <Balls main={p.twoPlusBonus.main} booster={p.twoPlusBonus.booster} size="sm" />
                            <Badge
                              tone={
                                p.twoPlusBonus.hit == null ? 'neutral' : p.twoPlusBonus.hit ? 'mint' : 'neutral'
                              }
                            >
                              {p.twoPlusBonus.hit == null
                                ? 'Awaiting draw'
                                : p.twoPlusBonus.hit
                                  ? 'Strict hit'
                                  : 'No hit'}
                            </Badge>
                          </div>
                        ) : (
                          <span className="text-[12px] text-[var(--text-3)]">—</span>
                        )}
                      </td>
                      <td>
                        {p.actualMain ? (
                          <Balls main={p.actualMain} booster={p.actualBooster} size="sm" />
                        ) : (
                          <span className="text-[12px] text-[var(--text-3)]">Awaiting draw</span>
                        )}
                      </td>
                      <td>
                        <Badge
                          tone={
                            p.mainHits == null ? 'neutral' : hitsOf(p) >= 3 ? 'mint' : hitsOf(p) === 2 ? 'sky' : 'neutral'
                          }
                        >
                          {p.mainHits == null ? 'Pending' : `${hitsOf(p)} hits${p.boosterHit ? ' (incl. B)' : ''}`}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="divide-y divide-[var(--line)] md:hidden">
              {predictions.map((p) => (
                <div key={p.id} className="px-4 py-4">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13px] font-medium text-[var(--text)]">{formatDate(p.predictionDate)}</span>
                      <Badge tone={p.drawType === 'lunchtime' ? 'gold' : 'sky'}>
                        {p.drawType === 'lunchtime' ? 'Lunchtime' : 'Teatime'}
                      </Badge>
                    </div>
                    <Badge
                      tone={p.mainHits == null ? 'neutral' : hitsOf(p) >= 3 ? 'mint' : hitsOf(p) === 2 ? 'sky' : 'neutral'}
                    >
                      {p.mainHits == null ? 'Pending' : `${hitsOf(p)} hits${p.boosterHit ? ' (incl. B)' : ''}`}
                    </Badge>
                  </div>
                  <div className="mt-3 space-y-2">
                    <div>
                      <p className="eyebrow mb-1">Prediction</p>
                      <Balls main={p.predictedMain} booster={p.predictedBooster} size="sm" />
                    </div>
                    {p.twoPlusBonus ? (
                      <div>
                        <p className="eyebrow mb-1">2+Bonus line (derived)</p>
                        <div className="flex flex-wrap items-center gap-2">
                          <Balls main={p.twoPlusBonus.main} booster={p.twoPlusBonus.booster} size="sm" />
                          <Badge
                            tone={
                              p.twoPlusBonus.hit == null ? 'neutral' : p.twoPlusBonus.hit ? 'mint' : 'neutral'
                            }
                          >
                            {p.twoPlusBonus.hit == null
                              ? 'Awaiting draw'
                              : p.twoPlusBonus.hit
                                ? 'Strict hit'
                                : 'No hit'}
                          </Badge>
                        </div>
                      </div>
                    ) : null}
                    {p.actualMain ? (
                      <div>
                        <p className="eyebrow mb-1">Result</p>
                        <Balls main={p.actualMain} booster={p.actualBooster} size="sm" />
                      </div>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </Card>
    </div>
  );
}