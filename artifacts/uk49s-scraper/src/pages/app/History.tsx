import { useMemo, useState } from 'react';
import { History as HistoryIcon, Filter, X } from 'lucide-react';
import { api, type DrawType } from '@/lib/api';
import { useAsync, formatDate } from '@/lib/useAsync';
import {
  Badge,
  Balls,
  Button,
  Card,
  EmptyState,
  ErrorState,
  PanelHeader,
  ProgressBar,
  Spinner,
  StatCard,
  Tabs,
  percent,
} from '@/components/ui';

type HitFilter = number | null; // 0-4, null = all
type BoosterFilter = boolean | null; // true, false, null = all
type StrategyFilter = string | null; // 'superhybrid', null = all

export default function History() {
  const [drawType, setDrawType] = useState<DrawType>('lunchtime');
  const [hitFilter, setHitFilter] = useState<HitFilter>(null);
  const [boosterFilter, setBoosterFilter] = useState<BoosterFilter>(null);
  const [strategyFilter, setStrategyFilter] = useState<StrategyFilter>(null);

  const data = useAsync(() => api.getPredictionHistory(drawType, 100), [drawType]);

  const predictions = data.data?.predictions ?? [];
  const resolved = useMemo(() => predictions.filter((p) => p.mainHits != null), [predictions]);

  // Apply filters
  const filtered = useMemo(() => {
    return predictions.filter((p) => {
      if (hitFilter !== null && p.mainHits !== hitFilter) return false;
      if (boosterFilter !== null && p.boosterHit !== boosterFilter) return false;
      if (strategyFilter !== null && p.strategy !== strategyFilter) return false;
      return true;
    });
  }, [predictions, hitFilter, boosterFilter, strategyFilter]);

  const avgHits = resolved.length
    ? resolved.reduce((sum, p) => sum + (p.mainHits ?? 0), 0) / resolved.length
    : null;
  const fourHitCount = resolved.filter((p) => p.mainHits === 4).length;
  const boosterHits = resolved.filter((p) => p.boosterHit).length;

  const label = drawType === 'lunchtime' ? 'Lunchtime' : 'Teatime';

  const hasActiveFilter = hitFilter !== null || boosterFilter !== null || strategyFilter !== null;

  function clearFilters() {
    setHitFilter(null);
    setBoosterFilter(null);
    setStrategyFilter(null);
  }

  // Hit distribution for the resolved predictions
  const hitDistribution = useMemo(() => {
    const dist: { hits: number; count: number }[] = [];
    for (let i = 0; i <= 4; i++) {
      dist.push({ hits: i, count: resolved.filter((p) => p.mainHits === i).length });
    }
    return dist;
  }, [resolved]);

  const maxDistCount = Math.max(...hitDistribution.map((d) => d.count), 1);

  function hitBadgeTone(hits: number | null): string {
    if (hits == null) return 'neutral';
    if (hits >= 3) return 'mint';
    if (hits === 2) return 'sky';
    return 'neutral';
  }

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
            { value: 'lunchtime', label: 'Lunchtime' },
            { value: 'teatime', label: 'Teatime' },
          ]}
          value={drawType}
          onChange={(value) => setDrawType(value as DrawType)}
        />
      </div>

      {data.data?.statsSince ? (
        <div className="rounded-lg border border-[var(--line)] bg-[var(--surface-2)] px-4 py-3 text-[12px] text-[var(--text-2)]">
          Statistics count only predictions from the current model, applied {formatDate(data.data.statsSince)}. Earlier
          predictions are kept but no longer counted.
        </div>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Predictions" value={predictions.length} hint={`${label} session`} tone="sky" />
        <StatCard label="Avg main hits" value={avgHits != null ? avgHits.toFixed(2) : '—'} hint={`${resolved.length} resolved`} tone="mint" />
        <StatCard label="4-hit rate" value={resolved.length ? percent(fourHitCount / resolved.length) : '—'} hint={`${fourHitCount} exact`} tone="gold" />
        <StatCard label="Booster hits" value={resolved.length ? percent(boosterHits / resolved.length) : '—'} hint={`${boosterHits} hits`} tone="violet" />
      </div>

      {/* Hit distribution chart */}
      <Card>
        <PanelHeader title="Hit distribution" subtitle="How many main numbers matched per prediction" />
        <div className="px-5 py-5">
          <div className="space-y-2">
            {hitDistribution.map(({ hits, count }) => {
              const pct = resolved.length ? (count / resolved.length) * 100 : 0;
              return (
                <div key={hits} className="flex items-center gap-3">
                  <span className="mono w-16 text-[11.5px] text-[var(--text-3)]">{hits} hit{hits !== 1 ? 's' : ''}</span>
                  <div className="flex-1">
                    <ProgressBar value={pct} tone={hitBadgeTone(hits)} />
                  </div>
                  <span className="mono w-10 text-right text-[11.5px] text-[var(--text-2)]">{count}</span>
                </div>
              );
            })}
          </div>
        </div>
      </Card>

      {/* Pattern filter */}
      <Card>
        <PanelHeader
          title="Pattern filter"
          subtitle={hasActiveFilter ? `${filtered.length} of ${predictions.length} predictions shown` : 'Filter predictions by pattern'}
          right={hasActiveFilter ? <Button size="sm" variant="ghost" onClick={clearFilters}><X size={14} /> Clear</Button> : <Filter size={16} className="text-[var(--text-3)]" />}
        />
        <div className="px-5 py-4 space-y-4">
          {/* Hit count filter */}
          <div className="space-y-2">
            <p className="text-[11.5px] font-medium text-[var(--text-2)] uppercase">Main hits</p>
            <div className="flex flex-wrap gap-1.5">
              {[0, 1, 2, 3, 4].map((hits) => {
                const count = resolved.filter((p) => p.mainHits === hits).length;
                const active = hitFilter === hits;
                return (
                  <button
                    key={hits}
                    onClick={() => setHitFilter(active ? null : hits)}
                    className={`flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-[12px] transition-all ${
                      active
                        ? 'border-[var(--mint)] bg-[var(--mint)]/20 font-medium text-[var(--mint)]'
                        : 'border-[var(--line)] bg-[var(--surface-2)] text-[var(--text-2)] hover:border-[var(--text-3)]'
                    }`}
                  >
                    <span>{hits}</span>
                    <span className="text-[var(--text-3)]">{count}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Booster filter */}
          <div className="space-y-2">
            <p className="text-[11.5px] font-medium text-[var(--text-2)] uppercase">Booster</p>
            <div className="flex flex-wrap gap-1.5">
              <button
                onClick={() => setBoosterFilter(boosterFilter === true ? null : true)}
                className={`rounded-md border px-3 py-1.5 text-[12px] transition-all ${
                  boosterFilter === true
                    ? 'border-[var(--violet)] bg-[var(--violet)]/20 font-medium text-[var(--violet)]'
                    : 'border-[var(--line)] bg-[var(--surface-2)] text-[var(--text-2)] hover:border-[var(--text-3)]'
                }`}
              >
                Hit ({resolved.filter((p) => p.boosterHit).length})
              </button>
              <button
                onClick={() => setBoosterFilter(boosterFilter === false ? null : false)}
                className={`rounded-md border px-3 py-1.5 text-[12px] transition-all ${
                  boosterFilter === false
                    ? 'border-[var(--sky)] bg-[var(--sky)]/20 font-medium text-[var(--sky)]'
                    : 'border-[var(--line)] bg-[var(--surface-2)] text-[var(--text-2)] hover:border-[var(--text-3)]'
                }`}
              >
                Miss ({resolved.filter((p) => !p.boosterHit).length})
              </button>
            </div>
          </div>

          {/* Strategy filter */}
          <div className="space-y-2">
            <p className="text-[11.5px] font-medium text-[var(--text-2)] uppercase">Strategy</p>
            <div className="flex flex-wrap gap-1.5">
              <button
                onClick={() => setStrategyFilter(strategyFilter === 'superhybrid' ? null : 'superhybrid')}
                className={`rounded-md border px-3 py-1.5 text-[12px] transition-all ${
                  strategyFilter === 'superhybrid'
                    ? 'border-[var(--gold)] bg-[var(--gold)]/20 font-medium text-[var(--gold)]'
                    : 'border-[var(--line)] bg-[var(--surface-2)] text-[var(--text-2)] hover:border-[var(--text-3)]'
                }`}
              >
                SuperHybrid ({resolved.filter((p) => p.strategy === 'superhybrid').length})
              </button>
              <button
                onClick={() => setStrategyFilter(strategyFilter === null ? 'legacy' : null)}
                className={`rounded-md border px-3 py-1.5 text-[12px] transition-all ${
                  strategyFilter === 'legacy'
                    ? 'border-[var(--gold)] bg-[var(--gold)]/20 font-medium text-[var(--gold)]'
                    : 'border-[var(--line)] bg-[var(--surface-2)] text-[var(--text-2)] hover:border-[var(--text-3)]'
                }`}
              >
                Legacy ({resolved.filter((p) => p.strategy !== 'superhybrid').length})
              </button>
            </div>
          </div>
        </div>
      </Card>

      <Card className="overflow-hidden">
        <PanelHeader
          title={`${label} predictions`}
          subtitle={hasActiveFilter ? `${filtered.length} filtered` : 'Most recent first'}
          right={<HistoryIcon size={16} className="text-[var(--text-3)]" />}
        />

        {data.loading ? (
          <Spinner label="Loading history…" />
        ) : data.error ? (
          <ErrorState message={data.error} onRetry={data.reload} />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<HistoryIcon size={20} />}
            title={hasActiveFilter ? 'No predictions match the filter' : 'No predictions recorded yet'}
            description={
              hasActiveFilter
                ? 'Try adjusting your filter criteria.'
                : 'Once predictions are generated, their results and hit statistics appear here.'
            }
            action={hasActiveFilter ? <Button size="sm" variant="ghost" onClick={clearFilters}>Clear filters</Button> : undefined}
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
                    <th>Result</th>
                    <th>Hits</th>
                    <th>Booster</th>
                    <th>Strategy</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((p) => (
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
                        {p.actualMain ? (
                          <Balls main={p.actualMain} booster={p.actualBooster} size="sm" />
                        ) : (
                          <span className="text-[12px] text-[var(--text-3)]">Awaiting draw</span>
                        )}
                      </td>
                      <td>
                        <div className="flex items-center gap-2">
                          <Badge tone={hitBadgeTone(p.mainHits)}>
                            {p.mainHits == null ? 'Pending' : `${p.mainHits} / 4`}
                          </Badge>
                          {p.mainHits != null && (
                            <div className="w-12">
                              <ProgressBar value={(p.mainHits / 4) * 100} tone={hitBadgeTone(p.mainHits)} />
                            </div>
                          )}
                        </div>
                      </td>
                      <td>
                        {p.mainHits == null ? (
                          <span className="text-[12px] text-[var(--text-3)]">—</span>
                        ) : p.boosterHit ? (
                          <Badge tone="violet">Hit</Badge>
                        ) : (
                          <Badge tone="neutral">Miss</Badge>
                        )}
                      </td>
                      <td>
                        {p.strategy ? (
                          <Badge tone="gold">{p.strategy}</Badge>
                        ) : (
                          <span className="text-[12px] text-[var(--text-3)]">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="divide-y divide-[var(--line)] md:hidden">
              {filtered.map((p) => (
                <div key={p.id} className="px-4 py-4">
                  <div className="flex items-center justify-between">
                    <span className="text-[13px] font-medium text-[var(--text)]">{formatDate(p.predictionDate)}</span>
                    <div className="flex items-center gap-2">
                      <Badge tone={hitBadgeTone(p.mainHits)}>
                        {p.mainHits == null ? 'Pending' : `${p.mainHits} hits`}
                      </Badge>
                      {p.boosterHit && p.mainHits != null ? (
                        <Badge tone="violet" className="text-[10px]">B+</Badge>
                      ) : null}
                    </div>
                  </div>
                  <div className="mt-3 space-y-2">
                    <div>
                      <p className="eyebrow mb-1">Prediction</p>
                      <Balls main={p.predictedMain} booster={p.predictedBooster} size="sm" />
                    </div>
                    {p.actualMain ? (
                      <div>
                        <p className="eyebrow mb-1">Result</p>
                        <Balls main={p.actualMain} booster={p.actualBooster} size="sm" />
                      </div>
                    ) : (
                      <div>
                        <p className="eyebrow mb-1">Result</p>
                        <span className="text-[12px] text-[var(--text-3)]">Awaiting draw</span>
                      </div>
                    )}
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