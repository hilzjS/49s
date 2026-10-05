import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, RefreshCw, Sparkles, Target, TrendingUp, Wand2, Filter, X } from 'lucide-react';
import { api, backtestApi, type DrawType } from '@/lib/api';
import { useAsync, formatDate, formatDateTime } from '@/lib/useAsync';
import { useAuth } from '@/lib/auth';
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
  Tabs,
  percent,
} from '@/components/ui';

export default function Predictions() {
  const [drawType, setDrawType] = useState<DrawType>('lunchtime');
  const { isAdmin, profile } = useAuth();
  const userId = profile?.id ?? null;
  const userPlan = profile?.plan_id ?? 'free';
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);

  const latest = useAsync(() => api.getLatestPrediction(drawType), [drawType]);
  const model = useAsync(() => api.getActiveModel(drawType), [drawType]);
  const backtest = useAsync(() => backtestApi.getBacktestLatest(drawType), [drawType]);
  const history = useAsync(() => api.getPredictionHistory(drawType, 20), [drawType]);

  const label = drawType === 'lunchtime' ? 'Lunchtime' : 'Teatime';
    const prediction = latest.data?.prediction;
    const bt = backtest.data?.backtest;
    const activeModel = model.data?.model;
  
    // --- Pattern filter state ---
    const [hitFilter, setHitFilter] = useState<number | null>(null); // 0-4, null = all
    const [boosterFilter, setBoosterFilter] = useState<boolean | null>(null); // true/false/null
  
    // Apply filters to predictions
    const filtered = useMemo(() => {
      return history.data?.predictions ?? [];
    }, [history.data]);
  
    const filteredResolved = useMemo(() => {
      return (filtered ?? []).filter((p) => p.mainHits != null);
    }, [filtered]);
  
    const hasActiveFilter = hitFilter !== null || boosterFilter !== null;
  
    const avgHits = filteredResolved.length
      ? filteredResolved.reduce((sum, p) => sum + (p.mainHits ?? 0), 0) / filteredResolved.length
      : null;
    const fourHitCount = filteredResolved.filter((p) => p.mainHits === 4).length;
    const boosterHits = filteredResolved.filter((p) => p.boosterHit).length;

  function clearFilters() {
    setHitFilter(null);
    setBoosterFilter(null);
  }

  // Hit distribution for filtered predictions
  const hitDistribution = useMemo(() => {
    const dist: { hits: number; count: number }[] = [];
    for (let i = 0; i <= 4; i++) {
      dist.push({ hits: i, count: filteredResolved.filter((p) => p.mainHits === i).length });
    }
    return dist;
  }, [filteredResolved]);

  const maxDistCount = Math.max(...hitDistribution.map((d) => d.count), 1);

  function hitBadgeTone(hits: number | null): string {
    if (hits == null) return 'neutral';
    if (hits >= 3) return 'mint';
    if (hits === 2) return 'sky';
    return 'neutral';
  }

  // Poll quietly every minute so an "Awaiting draw" prediction updates to its
  // hits as soon as the result is recorded — no manual refresh, no spinner.
  useEffect(() => {
    const id = setInterval(() => latest.reload({ silent: true }), 60_000);
    return () => clearInterval(id);
  }, [latest.reload]);

  async function handleGenerate() {
    setGenerating(true);
    setGenerateError(null);
    try {
      await api.generatePrediction({ drawType, userId: userId ?? '' });
      latest.reload();
      model.reload();
    } catch (err) {
      setGenerateError(err instanceof Error ? err.message : 'Could not generate a prediction');
    } finally {
      setGenerating(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="eyebrow">Product</p>
          <h1 className="mt-1.5 text-[26px] font-semibold tracking-[-0.02em]">Today’s Predictions</h1>
        </div>
        <div className="flex items-center gap-2">
          <Tabs
            items={[
              { value: 'lunchtime', label: 'Lunchtime' },
              { value: 'teatime', label: 'Teatime' },
            ]}
            value={drawType}
            onChange={(value) => setDrawType(value as DrawType)}
          />
          {isAdmin ? (
            <Button size="sm" variant="secondary" onClick={handleGenerate} loading={generating}>
              <Wand2 size={15} /> Generate
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" onClick={() => latest.reload()} aria-label="Refresh">
            <RefreshCw size={15} />
          </Button>
        </div>
      </div>

      {userPlan === 'free' && (
        <div className="flex items-center gap-3 text-[12px] text-[var(--text-2)]">
          <div className="flex items-center gap-1">
            <Target size={14} className="text-[var(--text)]" />
            <span className="font-medium">Free plan: 2 predictions per week</span>
          </div>
        </div>
      )}

      {generateError ? (
        <div className="rounded-lg border border-[var(--coral)]/40 bg-[var(--coral)]/10 px-4 py-3 text-[12.5px] text-[#ffc0b8]">
          {userPlan === 'free' && generateError.toLowerCase().includes('limit reached') ? (
            <div className="space-y-1">
              <div className="font-medium">Free plan prediction limit reached</div>
              <div className="text-[var(--text-3)]">{generateError}</div>
              <div className="pt-1">
                <a
                  href="/plans"
                  className="font-medium underline text-[var(--text-2)] hover:text-[var(--text)]"
                >
                  Upgrade to Pro or VIP for unlimited predictions
                </a>
              </div>
            </div>
          ) : (
            generateError
          )}
        </div>
      ) : null}

      {latest.loading ? (
        <Card>
          <Spinner label={`Loading ${label} prediction…`} />
        </Card>
      ) : latest.error && latest.status !== 404 ? (
        <ErrorState message={latest.error} onRetry={latest.reload} />
      ) : !prediction ? (
        <Card>
          <EmptyState
            icon={<Target size={20} />}
            title={`No ${label} prediction available`}
            description={
              isAdmin
                ? 'Historical draws are loaded — generate the first prediction for this session.'
                : 'The model generates a prediction for each session once history is available.'
            }
            action={isAdmin ? (
              <Button onClick={handleGenerate} loading={generating}>
                <Wand2 size={15} /> Generate {label} prediction
              </Button>
            ) : undefined}
          />
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <div className="app-gradient border-b border-[var(--line)] px-6 py-7">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <Badge tone="gold">
                  <Sparkles size={12} /> {label}
                </Badge>
                <span className="text-[12.5px] text-[var(--text-3)]">{formatDate(prediction.predictionDate)}</span>
              </div>
              <Badge tone={prediction.status === 'pending' || prediction.status === 'generated' ? 'neutral' : 'mint'}>
                {prediction.status === 'pending' || prediction.status === 'generated'
                  ? 'Awaiting draw'
                  : `${prediction.mainHits ?? 0} hits${prediction.boosterHit ? ' · booster' : ''}`}
              </Badge>
            </div>

            <div className="mt-6">
              <p className="eyebrow">Main numbers</p>
              <div className="mt-3">
                <Balls main={prediction.predictedMain} size="lg" />
              </div>
            </div>

            <div className="mt-6 flex flex-wrap items-end gap-10">
              <div>
                <p className="eyebrow">Booster</p>
                <div className="mt-3">
                  <Balls main={[]} booster={prediction.predictedBooster} size="lg" />
                </div>
              </div>
              {prediction.actualMain && prediction.actualMain.length > 0 ? (
                <div>
                  <p className="eyebrow">Actual draw</p>
                  <div className="mt-3">
                    <Balls main={prediction.actualMain} booster={prediction.actualBooster} size="sm" />
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          <div className="grid gap-4 px-6 py-5 sm:grid-cols-3">
            <div>
              <p className="eyebrow">Model used</p>
              <p className="mono mt-1.5 text-[13px] text-[var(--text)]">
                {activeModel && activeModel.id !== null ? activeModel.version : 'engine defaults'}
              </p>
            </div>
            <div>
              <p className="eyebrow">Generated</p>
              <p className="mt-1.5 text-[13px] text-[var(--text)]">{formatDateTime(prediction.createdAt)}</p>
            </div>
            <div>
              <p className="eyebrow">Training cutoff</p>
              <p className="mt-1.5 text-[13px] text-[var(--text)]">{formatDate(prediction.trainingCutoff)}</p>
            </div>
          </div>

          {isAdmin ? (
            <div className="flex flex-wrap items-center gap-3 border-t border-[var(--line)] px-6 py-4">
              <Button size="sm" variant="secondary" onClick={handleGenerate} loading={generating}>
                <Wand2 size={14} /> Regenerate
              </Button>
              {generateError ? <span className="text-[12px] text-[var(--coral)]">{generateError}</span> : null}
            </div>
          ) : null}
        </Card>
      )}

      <div className="grid gap-4 lg:grid-cols-3">
        <Card>
          <PanelHeader title="Historical performance" subtitle={`${label} · recent predictions`} />
          <div className="px-5 py-5">
            <p className="stat-value">{avgHits != null ? avgHits.toFixed(2) : '—'}</p>
            <p className="mt-1 text-[12px] text-[var(--text-3)]">
              Average main hits across {filteredResolved.length} resolved predictions
            </p>
            <div className="mt-4 space-y-2">
              {[4, 3, 2, 1, 0].map((hits) => {
                const count = filteredResolved.filter((p) => p.mainHits === hits).length;
                const pct = filteredResolved.length ? (count / filteredResolved.length) * 100 : 0;
                return (
                  <div key={hits} className="flex items-center gap-3">
                    <span className="mono w-8 text-[11.5px] text-[var(--text-3)]">{hits} hit{hits !== 1 ? 's' : ''}</span>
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

        <Card>
          <PanelHeader title="Backtest statistics" subtitle="Walk-forward, out-of-sample" right={<TrendingUp size={16} className="text-[var(--text-3)]" />} />
          {backtest.loading ? (
            <Spinner />
          ) : !bt ? (
            <EmptyState title="No backtest yet" description="Backtest results appear once a run has completed." />
          ) : (
            <div className="space-y-4 px-5 py-5">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <p className="eyebrow">Avg hits</p>
                  <p className="stat-value-sm mt-1">{bt.avgHits.toFixed(3)}</p>
                </div>
                <div>
                  <p className="eyebrow">4-hit rate</p>
                  <p className="stat-value-sm mt-1">{percent(bt.fourHitRate)}</p>
                </div>
                <div>
                  <p className="eyebrow">Best line</p>
                  <p className="stat-value-sm mt-1">{bt.bestHits}</p>
                </div>
                <div>
                  <p className="eyebrow">Draws</p>
                  <p className="stat-value-sm mt-1">{bt.totalPredictions}</p>
                </div>
              </div>
              <div className="card-2 p-3 text-[12px]">
                <div className="flex justify-between text-[var(--text-2)]">
                  <span>Engine avg hits</span>
                  <span className="mono text-[var(--text)]">{bt.avgHits.toFixed(3)}</span>
                </div>
                <div className="mt-1.5 flex justify-between text-[var(--text-3)]">
                  <span>Random baseline</span>
                  <span className="mono">{bt.randomBaseline.toFixed(3)}</span>
                </div>
              </div>
            </div>
          )}
        </Card>

        <Card>
          <PanelHeader
            title="Model"
            subtitle={activeModel && activeModel.id !== null ? `Version ${activeModel.version}` : 'Engine defaults'}
          />
          {model.loading ? (
            <Spinner />
          ) : !activeModel || activeModel.id === null ? (
            <EmptyState
              title="No tuned champion yet"
              description="The engine uses its default weights until the optimizer locks a champion."
            />
          ) : (
            <div className="space-y-4 px-5 py-5">
              <div className="flex flex-wrap gap-2">
                <Badge tone={activeModel.targetMet ? 'mint' : 'neutral'}>
                  {activeModel.targetMet ? 'target met' : 'below target'}
                </Badge>
                {activeModel.candidatesTested != null ? (
                  <Badge tone="sky">{activeModel.candidatesTested} candidates</Badge>
                ) : null}
              </div>
              <div>
                <p className="eyebrow">Engine weights</p>
                <div className="mt-3 space-y-2">
                  {topWeights.map(([name, value]) => (
                    <div key={name} className="flex items-center gap-3">
                      <span className="w-24 truncate text-[11.5px] text-[var(--text-3)]">{name}</span>
                      <div className="flex-1">
                        <ProgressBar value={(value / maxWeight) * 100} tone="sky" />
                      </div>
                      <span className="mono w-12 text-right text-[11.5px] text-[var(--text-2)]">
                        {value.toFixed(2)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </Card>
      </div>

      <div className="card-2 flex items-start gap-3 p-4">
        <AlertTriangle size={17} className="mt-0.5 shrink-0 text-[var(--gold)]" />
        <p className="text-[12px] leading-relaxed text-[var(--text-2)]">
          These predictions are the output of statistical models applied to historical data. UK49s draws are
          random and independent — no prediction can guarantee a result.
        </p>
      </div>

      {/* Pattern filter panel */}
      {hasActiveFilter && (
        <Card className="mt-6">
          <PanelHeader
            title="Pattern filter"
            subtitle={`${filteredResolved.length} of ${history.data?.predictions?.length ?? 0} predictions shown`}
            right={
              <Button size="sm" variant="ghost" onClick={clearFilters}>
                <X size={14} /> Clear
              </Button>
            }
          />
          <div className="px-5 py-4 space-y-3">
            {/* Hit count filter */}
            <div>
              <p className="text-[11px] font-medium text-[var(--text-2)] uppercase">Main hits</p>
              <div className="flex flex-wrap gap-1">
                {[0, 1, 2, 3, 4].map((hits) => {
                  const count = filteredResolved.filter((p) => p.mainHits === hits).length;
                  const active = hitFilter === hits;
                  return (
                    <button
                      key={hits}
                      onClick={() => setHitFilter(active ? null : hits)}
                      className={`flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-[11px] transition-all ${
                        active
                          ? 'border-[var(--mint)] bg-[var(--mint)]/20 font-medium text-[var(--mint)]'
                          : 'border-[var(--line)] bg-[var(--surface-2)] text-[var(--text-2)] hover:border-[var(--text-3)]'}
                    >
                      <span>{hits}</span>
                      <span className="text-[var(--text-3)]">{count}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Booster filter */}
            <div>
              <p className="text-[11px] font-medium text-[var(--text-2)] uppercase">Booster</p>
              <div className="flex flex-wrap gap-1">
                <button
                  onClick={() => setBoosterFilter(boosterFilter === true ? null : true)}
                  className={`rounded-md border px-2.5 py-1.5 text-[11px] transition-all ${
                    boosterFilter === true
                      ? 'border-[var(--violet)] bg-[var(--violet)]/20 font-medium text-[var(--violet)]'
                      : 'border-[var(--line)] bg-[var(--surface-2)] text-[var(--text-2)] hover:border-[var(--text-3)]'}
                >
                  Hit ({filteredResolved.filter((p) => p.boosterHit).length})
                </button>
                <button
                  onClick={() => setBoosterFilter(boosterFilter === false ? null : false)}
                  className={`rounded-md border px-2.5 py-1.5 text-[11px] transition-all ${
                    boosterFilter === false
                      ? 'border-[var(--sky)] bg-[var(--sky)]/20 font-medium text-[var(--sky)]'
                      : 'border-[var(--line)] bg-[var(--surface-2)] text-[var(--text-2)] hover:border-[var(--text-3)]'}
                >
                  Miss ({filteredResolved.filter((p) => !p.boosterHit).length})
                </button>
              </div>
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}