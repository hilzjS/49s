import { useState } from 'react';
import { GitCompareArrows, Play, Shuffle, TrendingUp, BarChart3, Clock } from 'lucide-react';
import {
  api,
  getAdminKey,
  type DrawType,
  type SuperHybridConfig,
  type SuperHybridExtendedConfig,
  type SuperHybridLivePrediction,
  type SuperHybridModelMeta,
  type SuperHybridReport,
  type SuperHybridRun,
  type SuperHybridWeights,
  type AblationReport,
  type WalkForwardReport,
  type DiagnosticsReport,
} from '@/lib/api';
import { useAsync, formatDate } from '@/lib/useAsync';
import {
  Badge,
  Balls,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Field,
  Input,
  PanelHeader,
  ProgressBar,
  Spinner,
  Tabs,
  percent,
} from '@/components/ui';

const SESSION_LABEL: Record<DrawType, string> = { lunchtime: 'Lunchtime', teatime: 'Teatime' };

const WEIGHT_LABELS: { key: keyof SuperHybridWeights; label: string }[] = [
  { key: 'existingModel', label: 'Existing model' },
  { key: 'crossSession', label: 'Cross-session' },
  { key: 'frequency', label: 'Frequency' },
  { key: 'recency', label: 'Recency' },
  { key: 'gap', label: 'Gap / overdue' },
  { key: 'pair', label: 'Pair / co-occurrence' },
  { key: 'flipFlop', label: 'Flip-Flop' },
  { key: 'pattern', label: 'Pattern filter' },
];

function MetricsGrid({ metrics, title, subtitle }: { metrics: SuperHybridSessionMetrics; title: string; subtitle: string }) {
  return (
    <Card>
      <PanelHeader title={title} subtitle={subtitle} />
      <div className="grid grid-cols-2 gap-4 p-5 sm:grid-cols-4">
        <div>
          <p className="eyebrow">Predictions</p>
          <p className="stat-value-sm mt-1">{metrics.testedDraws}</p>
        </div>
        <div>
          <p className="eyebrow">Avg hits</p>
          <p className="stat-value-sm mt-1">{metrics.avgHits.toFixed(3)}</p>
        </div>
        <div>
          <p className="eyebrow">4-hit rate</p>
          <p className="stat-value-sm mt-1">{percent(metrics.fourHitRate)}</p>
        </div>
        <div>
          <p className="eyebrow">2+ hit rate</p>
          <p className="stat-value-sm mt-1">{percent(metrics.rate2Plus)}</p>
        </div>
        <div>
          <p className="eyebrow">3+ hit rate</p>
          <p className="stat-value-sm mt-1">{percent(metrics.rate3Plus)}</p>
        </div>
        <div>
          <p className="eyebrow">Zero-hit rate</p>
          <p className="stat-value-sm mt-1">{percent(metrics.zeroHitRate)}</p>
        </div>
        <div>
          <p className="eyebrow">Random</p>
          <p className="stat-value-sm mt-1 text-[var(--text-2)]">{metrics.randomAvgHits.toFixed(3)}</p>
        </div>
        <div>
          <p className="eyebrow">Frequency</p>
          <p className="stat-value-sm mt-1 text-[var(--text-2)]">{metrics.frequencyAvgHits.toFixed(3)}</p>
        </div>
        <div>
          <p className="eyebrow">vs random</p>
          <p className="stat-value-sm mt-1 text-[var(--text-2)]">{percent(metrics.edgeVsRandom)}</p>
        </div>
        <div>
          <p className="eyebrow">vs frequency</p>
          <p className="stat-value-sm mt-1 text-[var(--text-2)]">{percent(metrics.edgeVsFrequency)}</p>
        </div>
      </div>
      <div className="space-y-2 border-t border-[var(--line)] p-5">
        {[...metrics.hitDistribution].reverse().map((entry) => (
          <div key={entry.hits} className="flex items-center gap-3">
            <span className="mono w-16 text-[11.5px] text-[var(--text-3)]">{entry.hits} hits</span>
            <div className="flex-1">
              <ProgressBar value={entry.pct} tone={entry.hits >= 3 ? 'mint' : 'gold'} />
            </div>
            <span className="mono w-20 text-right text-[11.5px] text-[var(--text-2)]">
              {entry.lines} · {entry.pct.toFixed(1)}%
            </span>
          </div>
        ))}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// SuperHybrid cross-session backtest
// ---------------------------------------------------------------------------

function LivePrediction() {
  // The latest actual draw drives the call — no session is requested.
  const state = useAsync(() => api.getSuperHybridPrediction(), []);
  const prediction: SuperHybridLivePrediction | undefined = state.data?.prediction;

  return (
    <Card>
      <PanelHeader
        title="Live flip-flop call"
        subtitle={state.data?.error ?? 'Latest actual draw → opposite session'}
        right={<Shuffle size={16} className="text-[var(--text-3)]" />}
      />
      {state.loading ? (
        <Spinner />
      ) : state.error ? (
        <ErrorState message={state.error} onRetry={state.reload} />
      ) : !prediction ? (
        <EmptyState title="No flip-flop call available" description={state.data?.error ?? 'A prediction needs a latest draw, an opposite-session successor and enough history.'} />
      ) : (
        <div className="space-y-4 px-5 py-5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="sky">
              Source: {SESSION_LABEL[prediction.cycle.sourceSession].toUpperCase()} {prediction.cycle.sourceDate}
            </Badge>
            <Badge tone="violet">Predicting {SESSION_LABEL[prediction.cycle.targetSession].toUpperCase()}</Badge>
            <Badge>{formatDate(prediction.targetDate)}</Badge>
          </div>
          <p className="text-[11.5px] text-[var(--text-3)]">
            Cycle key <span className="mono">{prediction.cycleKey}</span> — idempotent; a new draw flips the direction.
          </p>
          <div>
            <p className="eyebrow">Source numbers</p>
            <div className="mt-2">
              <Balls main={prediction.source.numbers} booster={prediction.source.bonus_numbers[0]} size="sm" />
            </div>
          </div>
          <div>
            <p className="eyebrow">Prediction</p>
            <div className="mt-2">
              <Balls main={prediction.numbers} booster={prediction.bonus_numbers[0]} size="lg" />
            </div>
          </div>
          <p className="text-[11.5px] text-[var(--text-3)]">
            {prediction.sourceLabel} · confidence {percent(prediction.confidence)} · {prediction.version}
          </p>
        </div>
      )}
    </Card>
  );
}

function ConfigCard({ config }: { config: SuperHybridConfig }) {
  const weights = WEIGHT_LABELS.map(({ key, label }) => ({ key, label, value: config.weights[key] }));
  const max = Math.max(0.001, ...weights.map((w) => w.value));
  return (
    <Card>
      <PanelHeader
        title="SuperHybrid configuration"
        subtitle={`${config.version} · model config ${config.id ?? '—'} · ${config.lookback} draw lookback`}
        right={<TrendingUp size={16} className="text-[var(--text-3)]" />}
      />
      <div className="space-y-3 p-5">
        {weights.map((weight) => (
          <div key={weight.key} className="flex items-center gap-3">
            <span className="w-36 truncate text-[11.5px] text-[var(--text-3)]">{weight.label}</span>
            <div className="flex-1">
              <ProgressBar value={(weight.value / max) * 100} tone="violet" />
            </div>
            <span className="mono w-12 text-right text-[11.5px] text-[var(--text-2)]">{weight.value.toFixed(2)}</span>
          </div>
        ))}
        <p className="text-[11.5px] text-[var(--text-3)]">
          Weights are configured for the strategy — they are not auto-optimised.
        </p>
      </div>
    </Card>
  );
}

function ExtendedConfigCard({ config }: { config: SuperHybridExtendedConfig }) {
  const [direction, setDirection] = useState<"LUNCH_TO_TEA" | "TEA_TO_LUNCH">("LUNCH_TO_TEA");
  const currentWeights = config.directionWeights[direction];
  const max = Math.max(0.001, ...WEIGHT_LABELS.map((w) => currentWeights[w.key]));

  return (
    <Card>
      <PanelHeader
        title="Direction-specific weights"
        subtitle={`${config.version} · flip-flop strength ${config.flipFlopStrength.toFixed(2)} · ${config.enableFlipFlop ? 'ON' : 'OFF'}`}
        right={<BarChart3 size={16} className="text-[var(--text-3)]" />}
      />
      <div className="flex gap-2 p-5 pb-3">
        <Tabs
          items={[
            { value: 'LUNCH_TO_TEA', label: 'LUNCH → TEA' },
            { value: 'TEA_TO_LUNCH', label: 'TEA → LUNCH' },
          ]}
          value={direction}
          onChange={(value) => setDirection(value as "LUNCH_TO_TEA" | "TEA_TO_LUNCH")}
        />
      </div>
      <div className="space-y-3 px-5">
        {WEIGHT_LABELS.map(({ key, label }) => (
          <div key={key} className="flex items-center gap-3">
            <span className="w-36 truncate text-[11.5px] text-[var(--text-3)]">{label}</span>
            <div className="flex-1">
              <ProgressBar value={(currentWeights[key] / max) * 100} tone="violet" />
            </div>
            <span className="mono w-12 text-right text-[11.5px] text-[var(--text-2)]">{currentWeights[key].toFixed(2)}</span>
          </div>
        ))}
      </div>
      <div className="border-t border-[var(--line)] p-5">
        <p className="text-[11.5px] text-[var(--text-3)]">
          Optimization coefficients: bonus2={config.optimizationScore.bonus2}, bonus3={config.optimizationScore.bonus3}, bonus4={config.optimizationScore.bonus4}, penalty0={config.optimizationScore.penalty0}
        </p>
      </div>
    </Card>
  );
}

function ExampleCard({ run, direction }: { run: SuperHybridRun | null; direction: string }) {
  if (!run) return null;
  return (
    <Card>
      <PanelHeader title={direction} subtitle="Concrete out-of-sample example" />
      <div className="space-y-3 p-5">
        <p className="text-[12px] text-[var(--text-2)]">
          Target <span className="mono text-[var(--text)]">{SESSION_LABEL[run.target_session].toUpperCase()} {run.target_date}</span>
          {' · '}Source <span className="mono text-[var(--text)]">{SESSION_LABEL[run.source_session].toUpperCase()} {run.source_date}</span>
        </p>
        <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-3)]">
          <span className="w-24">Source</span>
          <Balls main={run.source_numbers} booster={undefined} size="sm" />
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-3)]">
          <span className="w-24">Prediction</span>
          <Balls main={run.predicted} booster={run.predicted_booster} size="sm" />
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-3)]">
          <span className="w-24">Actual</span>
          <Balls main={run.actual} booster={run.actual_booster} size="sm" />
        </div>
        <div className="flex items-center gap-2">
          <Badge tone={run.mainHits >= 3 ? 'mint' : 'neutral'}>{run.mainHits} main hits</Badge>
          <Badge tone={run.boosterHit ? 'gold' : 'neutral'}>{run.boosterHit ? 'booster hit' : 'no booster'}</Badge>
        </div>
      </div>
    </Card>
  );
}

function ChronologyCheck({ runs }: { runs: SuperHybridRun[] }) {
  const valid = runs.filter((run) => {
    const sourceTs = `${run.source_date}T${run.source_session === 'lunchtime' ? '12:30' : '17:49'}`;
    const targetTs = `${run.target_date}T${run.target_session === 'lunchtime' ? '12:30' : '17:49'}`;
    return sourceTs < targetTs;
  }).length;
  const total = runs.length;

  return (
    <Card>
      <PanelHeader
        title="Chronology check"
        subtitle="Source timestamp &lt; target timestamp for every prediction"
        right={<Clock size={16} className="text-[var(--text-3)]" />}
      />
      <div className="grid grid-cols-2 gap-4 p-5 sm:grid-cols-4">
        <div>
          <p className="eyebrow">Total runs</p>
          <p className="stat-value-sm mt-1">{total}</p>
        </div>
        <div>
          <p className="eyebrow">Valid</p>
          <p className="stat-value-sm mt-1 text-[var(--mint)]">{valid}</p>
        </div>
        <div>
          <p className="eyebrow">Violations</p>
          <p className="stat-value-sm mt-1 text-[var(--coral)]">{total - valid}</p>
        </div>
        <div>
          <p className="eyebrow">Status</p>
          <p className="stat-value-sm mt-1">{valid === total ? '✓ Clean' : '✗ Issues'}</p>
        </div>
      </div>
    </Card>
  );
}

function AblationCard({ report }: { report: AblationReport }) {
  return (
    <Card>
      <PanelHeader
        title="Component ablation"
        subtitle="OOS impact of each component subset"
        right={<BarChart3 size={16} className="text-[var(--text-3)]" />}
      />
      <div className="space-y-2 p-5">
        {report.configs.map((cfg) => (
          <div key={cfg.config} className="flex items-center gap-3">
            <span className="w-10 mono text-[11.5px] text-[var(--text-3)]">{cfg.config}</span>
            <span className="w-48 truncate text-[11.5px] text-[var(--text-3)]">{cfg.label}</span>
            <div className="flex-1">
              <ProgressBar value={cfg.metrics.avgHits * 100} tone={cfg.config === report.best ? 'mint' : 'sky'} />
            </div>
            <span className="mono w-20 text-right text-[11.5px] text-[var(--text-2)]">
              {cfg.metrics.avgHits.toFixed(3)} avg · {percent(cfg.metrics.rate2Plus)} 2+ · {percent(cfg.metrics.fourHitRate)} 4
            </span>
          </div>
        ))}
        <p className="text-[11.5px] text-[var(--text-3)]">
          Best config: <span className="mono text-[var(--mint)]">{report.best}</span> (score {report.bestScore.toFixed(3)})
        </p>
      </div>
    </Card>
  );
}

function WalkForwardCard({ report, walkForwardWindow }: { report: WalkForwardReport; walkForwardWindow?: number }) {
  return (
    <Card>
      <PanelHeader
        title="Walk-forward validation"
        subtitle={`TRAIN → OPTIMIZE → VALIDATE → FREEZE → OOS TEST${walkForwardWindow ? ` · OOS window: ${walkForwardWindow} draws` : ''}`}
        right={<GitCompareArrows size={16} className="text-[var(--text-3)]" />}
      />
      <div className="space-y-2 p-5">
        {report.phases.map((phase) => (
          <div key={phase.name} className="flex items-center gap-3">
            <span className="w-20 mono text-[11.5px] text-[var(--text-3)]">{phase.name}</span>
            <span className="w-36 truncate text-[11.5px] text-[var(--text-3)]">{phase.startDate} → {phase.endDate}</span>
            <span className="mono w-16 text-right text-[11.5px] text-[var(--text-2)]">{phase.testedDraws} draws</span>
            <span className="mono w-20 text-right text-[11.5px] text-[var(--text-2)]">avg {phase.metrics.avgHits.toFixed(3)}</span>
            <span className="mono w-20 text-right text-[11.5px] text-[var(--text-2)]">score {phase.optimizationScore.toFixed(3)}</span>
          </div>
        ))}
        <div className="border-t border-[var(--line)] pt-2 mt-2">
          <p className="text-[11.5px] text-[var(--text-3)]">
            OOS: {report.oosMetrics.avgHits.toFixed(3)} avg · {percent(report.oosMetrics.rate2Plus)} 2+ · {percent(report.oosMetrics.fourHitRate)} 4 · score {report.oosOptimizationScore.toFixed(3)}
          </p>
        </div>
      </div>
    </Card>
  );
}

function DiagnosticsCard({ diagnostics }: { diagnostics: DiagnosticsReport }) {
  return (
    <Card>
      <PanelHeader
        title="Component effectiveness"
        subtitle="OOS impact from ablation (not weighted contribution)"
        right={<BarChart3 size={16} className="text-[var(--text-3)]" />}
      />
      <div className="space-y-2 p-5">
        {diagnostics.componentImpact.map((item) => {
          const label = WEIGHT_LABELS.find((w) => w.key === item.component)?.label ?? item.component;
          return (
            <div key={item.component} className="flex items-center gap-3">
              <span className="w-36 truncate text-[11.5px] text-[var(--text-3)]">{label}</span>
              <div className="flex-1">
                <ProgressBar value={Math.max(0, item.oosImpact) * 100 + 50} tone={item.oosImpact > 0 ? 'mint' : 'coral'} />
              </div>
              <span className="mono w-24 text-right text-[11.5px] text-[var(--text-2)]">
                impact {item.oosImpact > 0 ? '+' : ''}{item.oosImpact.toFixed(3)}
              </span>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function SuperHybridBacktest() {
  const [drawType, setDrawType] = useState<DrawType | 'both'>('both');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [busy, setBusy] = useState(false);
  const [meta, setMeta] = useState<SuperHybridModelMeta | null>(null);
  const [report, setReport] = useState<SuperHybridReport | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const config = useAsync(() => api.getSuperHybridConfig('lunchtime'), []);
  const extendedConfig = useAsync(() => api.getSuperHybridExtendedConfig('lunchtime'), []);

  async function run() {
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const response = await api.runSuperHybridBacktest({
        drawType: drawType === 'both' ? null : drawType,
        startDate: startDate || undefined,
        endDate: endDate || undefined,
      });
      setReport(response.report);
      setMeta(response.model);
      setMessage(
        response.report.testedDraws === 0
          ? (response.message ?? 'No flip-flop steps could be resolved for this window — zero predictions.')
          : `SuperHybrid backtest complete: ${response.report.testedDraws} predictions (LUNCH ${response.report.bySession.lunchtime.testedDraws} · TEA ${response.report.bySession.teatime.testedDraws}).`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'SuperHybrid backtest failed');
    } finally {
      setBusy(false);
    }
  }

  const directionLabel = (session: DrawType) => {
    const source = session === 'teatime' ? 'LUNCH' : 'TEA';
    return `${source} → ${SESSION_LABEL[session].toUpperCase()}`;
  };

  return (
    <div className="space-y-4">
      {message ? (
        <div className="rounded-lg border border-[var(--mint)]/40 bg-[var(--mint)]/10 px-4 py-3 text-[12.5px] text-[#9ff0d0]">{message}</div>
      ) : null}
      {error ? (
        <div className="rounded-lg border border-[var(--coral)]/40 bg-[var(--coral)]/10 px-4 py-3 text-[12.5px] text-[#ffc0b8]">{error}</div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        {config.data?.config ? <ConfigCard config={config.data.config} /> : <Card><Spinner /></Card>}
        {extendedConfig.data?.config ? <ExtendedConfigCard config={extendedConfig.data.config} /> : <Card><Spinner /></Card>}
      </div>

      <LivePrediction />

      <Card>
        <PanelHeader
          title="Run backtest — SuperHybrid"
          subtitle="Cross-session walk-forward · same sample for model, random and frequency"
          right={<Shuffle size={16} className="text-[var(--text-3)]" />}
        />
        <div className="flex flex-wrap items-end gap-3 p-5">
          <div className="flex flex-col gap-1.5 pb-1">
            <span className="label">Target session</span>
            <Tabs
              items={[
                { value: 'both', label: 'Both' },
                { value: 'lunchtime', label: 'Lunchtime' },
                { value: 'teatime', label: 'Teatime' },
              ]}
              value={drawType}
              onChange={(value) => setDrawType(value as DrawType | 'both')}
            />
          </div>
          <Field label="Start (optional)">
            <Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          </Field>
          <Field label="End (optional)">
            <Input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
          </Field>
          <Button onClick={run} loading={busy}>
            <Play size={15} /> Run SuperHybrid backtest
          </Button>
          {!getAdminKey() ? (
            <span className="pb-1 text-[11.5px] text-[var(--text-3)]">
              No admin key set — add it on the Scraper page only if the server rejects the request.
            </span>
          ) : null}
        </div>
      </Card>

      {report && meta ? (
        <div className="space-y-4">
          <Card>
            <PanelHeader title="Model" subtitle="What was evaluated" />
            <div className="grid grid-cols-2 gap-4 p-5 sm:grid-cols-4">
              <div>
                <p className="eyebrow">Model</p>
                <p className="mono mt-1 text-[13px] text-[var(--text)]">SuperHybrid</p>
              </div>
              <div>
                <p className="eyebrow">Version</p>
                <p className="mono mt-1 text-[13px] text-[var(--text)]">{meta.version}</p>
              </div>
              <div>
                <p className="eyebrow">Model config ID</p>
                <p className="mono mt-1 text-[13px] text-[var(--text)]">{meta.modelConfigId ?? '—'}</p>
              </div>
              <div>
                <p className="eyebrow">Lookback</p>
                <p className="mono mt-1 text-[13px] text-[var(--text)]">{meta.lookback}</p>
              </div>
              <div>
                <p className="eyebrow">Predicting</p>
                <p className="mt-1 text-[13px] text-[var(--text)]">{meta.targetSession === 'both' ? 'BOTH' : SESSION_LABEL[meta.targetSession].toUpperCase()}</p>
              </div>
              <div>
                <p className="eyebrow">Using</p>
                <p className="mt-1 text-[13px] text-[var(--text)]">
                  {meta.sourceSession === 'opposite' ? 'opposite session' : `latest ${SESSION_LABEL[meta.sourceSession as DrawType].toUpperCase()}`}
                </p>
              </div>
              <div>
                <p className="eyebrow">LUNCH → TEA</p>
                <p className="stat-value-sm mt-1">{report.directions.lunchToTea.testedDraws}</p>
              </div>
              <div>
                <p className="eyebrow">TEA → LUNCH</p>
                <p className="stat-value-sm mt-1">{report.directions.teaToLunch.testedDraws}</p>
              </div>
            </div>
          </Card>

          <MetricsGrid metrics={report.overall} title="Overall" subtitle={`${report.testedDraws} cross-session predictions`} />

          <div className="grid gap-4 lg:grid-cols-2">
            <MetricsGrid
              metrics={report.bySession.teatime}
              title="LUNCH → TEA"
              subtitle="Latest preceding LUNCH → TEA target"
            />
            <MetricsGrid
              metrics={report.bySession.lunchtime}
              title="TEA → LUNCH"
              subtitle="Latest preceding TEA → LUNCH target"
            />
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <ExampleCard run={report.examples.lunchToTea} direction={directionLabel('teatime')} />
            <ExampleCard run={report.examples.teaToLunch} direction={directionLabel('lunchtime')} />
          </div>

          <ChronologyCheck runs={report.runs} />

          <Card>
            <PanelHeader title="Component diagnostics" subtitle="Average weighted contribution over the predicted lines" />
            <div className="space-y-2 p-5">
              {report.diagnostics.map((item) => {
                const max = Math.max(0.001, ...report.diagnostics.map((d) => d.average));
                const label = WEIGHT_LABELS.find((w) => w.key === item.component)?.label ?? item.component;
                return (
                  <div key={item.component} className="flex items-center gap-3">
                    <span className="w-36 truncate text-[11.5px] text-[var(--text-3)]">{label}</span>
                    <div className="flex-1">
                      <ProgressBar value={(item.average / max) * 100} tone="sky" />
                    </div>
                    <span className="mono w-12 text-right text-[11.5px] text-[var(--text-2)]">{item.average.toFixed(3)}</span>
                  </div>
                );
              })}
            </div>
          </Card>

          <Card className="overflow-hidden">
            <PanelHeader title="Resolved predictions" subtitle="Newest first — verify the cross-session direction" />
            <div className="overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th>Target</th>
                    <th>Source</th>
                    <th>Prediction</th>
                    <th>Actual</th>
                    <th>Hits</th>
                    <th>Random</th>
                    <th>Freq</th>
                    <th>Chronology</th>
                  </tr>
                </thead>
                <tbody>
                  {[...report.runs].reverse().slice(0, 25).map((run) => {
                    const sourceTs = `${run.source_date}T${run.source_session === 'lunchtime' ? '12:30' : '17:49'}`;
                    const targetTs = `${run.target_date}T${run.target_session === 'lunchtime' ? '12:30' : '17:49'}`;
                    const chronValid = sourceTs < targetTs;
                    return (
                      <tr key={`${run.target_session}-${run.target_date}`}>
                        <td className="strong">
                          {SESSION_LABEL[run.target_session].toUpperCase()} {run.target_date}
                        </td>
                        <td>
                          {SESSION_LABEL[run.source_session].toUpperCase()} {run.source_date}
                        </td>
                        <td className="mono">{run.predicted.join(' ')}</td>
                        <td className="mono">{run.actual.join(' ')}</td>
                        <td>
                          <Badge tone={run.mainHits >= 3 ? 'mint' : 'neutral'}>{run.mainHits}</Badge>
                        </td>
                        <td className="mono">{run.randomHits}</td>
                        <td className="mono">{run.frequencyHits}</td>
                        <td>
                          <Badge tone={chronValid ? 'mint' : 'coral'}>
                            {chronValid ? '✓ valid' : '✗ invalid'}
                          </Badge>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Ablation & walk-forward panel
// ---------------------------------------------------------------------------

function AblationPanel() {
  const [drawType, setDrawType] = useState<DrawType | 'both'>('both');
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<AblationReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setError(null);
    try {
      const response = await api.runAblationBacktest({
        drawType: drawType === 'both' ? null : drawType,
        maxTests: 608,
      });
      setReport(response.report);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ablation backtest failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <PanelHeader
        title="Component ablation"
        subtitle="Evaluate each component subset out-of-sample"
        right={<BarChart3 size={16} className="text-[var(--text-3)]" />}
      />
      <div className="flex flex-wrap items-end gap-3 p-5">
        <div className="flex flex-col gap-1.5 pb-1">
          <span className="label">Target session</span>
          <Tabs
            items={[
              { value: 'both', label: 'Both' },
              { value: 'lunchtime', label: 'Lunchtime' },
              { value: 'teatime', label: 'Teatime' },
            ]}
            value={drawType}
            onChange={(value) => setDrawType(value as DrawType | 'both')}
          />
        </div>
        <Button onClick={run} loading={busy}>
          <Play size={15} /> Run ablation
        </Button>
      </div>
      {error ? (
        <div className="px-5 pb-4 text-[12.5px] text-[var(--coral)]">{error}</div>
      ) : null}
      {report ? <AblationCard report={report} /> : null}
    </Card>
  );
}

function WalkForwardPanel() {
  const [drawType, setDrawType] = useState<DrawType | 'both'>('both');
  const [walkForwardWindow, setWalkForwardWindow] = useState<number>(240);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<WalkForwardReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setError(null);
    try {
      const response = await api.runWalkForwardValidation({
        drawType: drawType === 'both' ? null : drawType,
        maxTests: 608,
        walkForwardWindow,
      });
      setReport(response.report);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Walk-forward validation failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <PanelHeader
        title="Walk-forward validation"
        subtitle="TRAIN → OPTIMIZE → VALIDATE → FREEZE → OOS TEST"
        right={<GitCompareArrows size={16} className="text-[var(--text-3)]" />}
      />
      <div className="flex flex-wrap items-end gap-3 p-5">
        <div className="flex flex-col gap-1.5 pb-1">
          <span className="label">Target session</span>
          <Tabs
            items={[
              { value: 'both', label: 'Both' },
              { value: 'lunchtime', label: 'Lunchtime' },
              { value: 'teatime', label: 'Teatime' },
            ]}
            value={drawType}
            onChange={(value) => setDrawType(value as DrawType | 'both')}
          />
        </div>
        <div className="flex flex-col gap-1.5 pb-1">
          <span className="label">Walk-forward window</span>
          <select
            value={walkForwardWindow}
            onChange={(e) => setWalkForwardWindow(Number(e.target.value))}
            className="rounded-md border border-[var(--line)] bg-[var(--bg-2)] px-3 py-2 text-[13px] text-[var(--text)] outline-none focus:border-[var(--accent)]"
          >
            <option value={120}>120 draws (~2 months)</option>
            <option value={180}>180 draws (~3 months)</option>
            <option value={240}>240 draws (~4 months)</option>
            <option value={360}>360 draws (~6 months)</option>
            <option value={608}>608 draws (~10 months)</option>
          </select>
        </div>
        <Button onClick={run} loading={busy}>
          <Play size={15} /> Run walk-forward
        </Button>
      </div>
      {error ? (
        <div className="px-5 pb-4 text-[12.5px] text-[var(--coral)]">{error}</div>
      ) : null}
      {report ? <WalkForwardCard report={report} walkForwardWindow={walkForwardWindow} /> : null}
    </Card>
  );
}

function DiagnosticsPanel() {
  const [drawType, setDrawType] = useState<DrawType>('lunchtime');
  const [busy, setBusy] = useState(false);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setError(null);
    try {
      const response = await api.getSuperHybridDiagnostics({ drawType });
      setDiagnostics(response.diagnostics);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Diagnostics failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <PanelHeader
        title="Component diagnostics"
        subtitle="OOS impact from ablation testing"
        right={<BarChart3 size={16} className="text-[var(--text-3)]" />}
      />
      <div className="flex flex-wrap items-end gap-3 p-5">
        <div className="flex flex-col gap-1.5 pb-1">
          <span className="label">Session</span>
          <Tabs
            items={[
              { value: 'lunchtime', label: 'Lunchtime' },
              { value: 'teatime', label: 'Teatime' },
            ]}
            value={drawType}
            onChange={(value) => setDrawType(value as DrawType)}
          />
        </div>
        <Button onClick={run} loading={busy}>
          <Play size={15} /> Run diagnostics
        </Button>
      </div>
      {error ? (
        <div className="px-5 pb-4 text-[12.5px] text-[var(--coral)]">{error}</div>
      ) : null}
      {diagnostics ? <DiagnosticsCard diagnostics={diagnostics} /> : null}
    </Card>
  );
}

export default function AdminBacktesting() {
  const [drawType, setDrawType] = useState<DrawType>('lunchtime');

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="eyebrow">Administration</p>
          <h1 className="mt-1.5 text-[26px] font-semibold tracking-[-0.02em]">Backtesting</h1>
          <p className="mt-1 text-[13px] text-[var(--text-3)]">
            Walk-forward validation. Each target draw is predicted using only information available before it.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Tabs
            items={[
              { value: 'lunchtime', label: 'Lunchtime' },
              { value: 'teatime', label: 'Teatime' },
            ]}
            value={drawType}
            onChange={(value) => setDrawType(value as DrawType)}
          />
        </div>
      </div>

      <SuperHybridBacktest />

      <div className="grid gap-4 lg:grid-cols-2">
        <AblationPanel />
        <WalkForwardPanel />
      </div>

      <DiagnosticsPanel />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Type definitions (re-exported from api.ts)
// ---------------------------------------------------------------------------

interface SuperHybridSessionMetrics {
  testedDraws: number;
  avgHits: number;
  bestHits: number;
  fourHitCount: number;
  fourHitRate: number;
  boosterRate: number;
  randomAvgHits: number;
  frequencyAvgHits: number;
  randomBoosterRate: number;
  frequencyBoosterRate: number;
  edgeVsRandom: number;
  edgeVsFrequency: number;
  hitDistribution: { hits: number; lines: number; pct: number }[];
  rate2Plus: number;
  rate3Plus: number;
  zeroHitRate: number;
}