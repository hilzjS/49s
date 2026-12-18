import { useEffect } from 'react';
import { Link } from 'wouter';
import {
  ArrowRight,
  BarChart3,
  CalendarClock,
  Moon,
  Sparkles,
  Sun,
  Target,
  TrendingUp,
  AlertTriangle,
} from 'lucide-react';
import { api, type DrawType, type Prediction } from '@/lib/api';
import { useAsync, formatDate, formatDateTime, greeting, type AsyncState } from '@/lib/useAsync';
import { useAuth } from '@/lib/auth';
import { CHANCE, compareToChance } from '@/lib/stats';
import { ChancePanel } from '@/components/ChancePanel';
import {
  Badge,
  Balls,
  Button,
  Card,
  EmptyState,
  ErrorState,
  PanelHeader,
  Spinner,
  StatCard,
} from '@/components/ui';

interface PredictionResponse {
  success: boolean;
  prediction: Prediction;
}

/** Hits include the booster: every pick (4 main + booster) counts vs all 7 drawn balls. */
function totalHits(p: { mainHits: number | null; boosterHit: boolean | null }): number {
  return (p.mainHits ?? 0) + (p.boosterHit ? 1 : 0);
}

function SessionPanel({
  drawType,
  icon,
  state,
}: {
  drawType: DrawType;
  icon: React.ReactNode;
  state: AsyncState<PredictionResponse>;
}) {
  const label = drawType === 'lunchtime' ? 'Lunchtime' : 'Teatime';
  const time = drawType === 'lunchtime' ? '12:30' : '17:49';

  if (state.loading) {
    return (
      <Card>
        <Spinner label={`Loading ${label} prediction…`} />
      </Card>
    );
  }

  if (state.error && state.status !== 404) {
    return (
      <Card>
        <ErrorState message={state.error} onRetry={state.reload} />
      </Card>
    );
  }

  const prediction = state.data?.prediction;
  if (!prediction) {
    return (
      <Card>
        <EmptyState
          icon={<Target size={20} />}
          title={`No ${label} prediction yet`}
          description="Nothing has been generated for this session yet."
        />
      </Card>
    );
  }

  const pending = prediction.status === 'pending' || prediction.status === 'generated';

  return (
    <Card className="overflow-hidden">
      <div className="flex items-center justify-between border-b border-[var(--line)] px-5 py-4">
        <div className="flex items-center gap-2.5">
          <span className="grid h-9 w-9 place-items-center rounded-xl bg-[var(--surface-3)] text-[var(--gold)]">
            {icon}
          </span>
          <div>
            <p className="text-[14px] font-semibold text-[var(--text)]">{label}</p>
            <p className="text-[11.5px] text-[var(--text-3)]">
              {formatDate(prediction.predictionDate)} · {time}
            </p>
          </div>
        </div>
        <Badge tone={pending ? 'neutral' : 'mint'}>
          {pending ? 'Pending draw' : `${totalHits(prediction)} hits`}
        </Badge>
      </div>

      <div className="px-5 py-5">
        <p className="eyebrow">Main numbers</p>
        <div className="mt-3">
          <Balls main={prediction.predictedMain} booster={prediction.predictedBooster} size="lg" />
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-[11.5px] text-[var(--text-3)]">
          {prediction.sourceSession && prediction.sourceDate ? (
            <span>
              Source{' '}
              <span className="mono text-[var(--text-2)]">
                {prediction.sourceSession === 'lunchtime' ? 'LUNCH' : 'TEA'} {formatDate(prediction.sourceDate)}
              </span>
            </span>
          ) : null}
          <span>
            Trained to <span className="mono text-[var(--text-2)]">{formatDate(prediction.trainingCutoff)}</span>
          </span>
          <span>
            Generated <span className="text-[var(--text-2)]">{formatDateTime(prediction.createdAt)}</span>
          </span>
        </div>
      </div>
    </Card>
  );
}

function ResultRow({
  label,
  state,
  index,
}: {
  label: string;
  state: AsyncState<{ success: boolean; draws: { drawDate: string; mainNumbers: number[]; boosterBall: number }[] }>;
  index: number;
}) {
  const draw = state.data?.draws?.[index];
  return (
    <div className="flex items-center justify-between gap-3 py-3">
      <div className="min-w-0">
        <p className="text-[12.5px] font-medium text-[var(--text)]">{label}</p>
        <p className="text-[11.5px] text-[var(--text-3)]">{formatDate(draw?.drawDate)}</p>
      </div>
      {draw ? (
        <Balls main={draw.mainNumbers} booster={draw.boosterBall} size="sm" />
      ) : (
        <span className="text-[12px] text-[var(--text-3)]">
          {state.loading ? 'Loading…' : 'No data'}
        </span>
      )}
    </div>
  );
}

export default function Home() {
  const { profile } = useAuth();
  const lunch = useAsync(() => api.getLatestPrediction('lunchtime'), []);
  const tea = useAsync(() => api.getLatestPrediction('teatime'), []);
  const lunchDraws = useAsync(() => api.getLatestDraws('lunchtime', 4), []);
  const teaDraws = useAsync(() => api.getLatestDraws('teatime', 4), []);
  const performance = useAsync(() => api.getSuperHybridPerformance(), []);
  const history = useAsync(() => api.getPredictionHistory('lunchtime', 5), []);
  const stuck = useAsync(() => api.getStuckPredictions(), []);

  const overall = performance.data?.performance.overall ?? null;
  const cmp = compareToChance(overall);

  // Keep the "Awaiting draw" cards current: while the page is open, poll quietly
  // every minute so a newly published result flips them to their hits without a
  // manual reload and without flashing a spinner.
  useEffect(() => {
    const id = setInterval(() => {
      lunch.reload({ silent: true });
      tea.reload({ silent: true });
    }, 60_000);
    return () => clearInterval(id);
  }, [lunch.reload, tea.reload]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="eyebrow">Today’s predictions</p>
          <h1 className="mt-1.5 text-[26px] font-semibold tracking-[-0.02em]">
            {greeting()}
            {profile?.full_name ? `, ${profile.full_name.split(' ')[0]}` : ''}
          </h1>
          <p className="mt-1 text-[13px] text-[var(--text-3)]">
            {new Date().toLocaleDateString('en-GB', {
              weekday: 'long',
              day: 'numeric',
              month: 'long',
              year: 'numeric',
            })}
          </p>
        </div>
        <Link href="/app/predictions">
          <Button variant="secondary">
            Full predictions <ArrowRight size={15} />
          </Button>
        </Link>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <SessionPanel drawType="lunchtime" icon={<Sun size={17} />} state={lunch} />
        <SessionPanel drawType="teatime" icon={<Moon size={17} />} state={tea} />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-1">
          <PanelHeader
            title="Latest results"
            subtitle="Most recent validated draws"
            right={<CalendarClock size={16} className="text-[var(--text-3)]" />}
          />
          <div className="divide-y divide-[var(--line)] px-5">
            <ResultRow label="Lunchtime" state={lunchDraws} index={0} />
            <ResultRow label="Teatime" state={teaDraws} index={0} />
          </div>
          <div className="border-t border-[var(--line)] px-5 py-3">
            <Link href="/app/results" className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--gold)]">
              Browse all results <ArrowRight size={13} />
            </Link>
          </div>
        </Card>

        <Card className="lg:col-span-2">
          <PanelHeader
            title="Previous results"
            subtitle="Recent draws across both sessions"
            right={<CalendarClock size={16} className="text-[var(--text-3)]" />}
          />
          <div className="divide-y divide-[var(--line)] px-5">
            <ResultRow label="Lunchtime" state={lunchDraws} index={1} />
            <ResultRow label="Teatime" state={teaDraws} index={1} />
            <ResultRow label="Lunchtime" state={lunchDraws} index={2} />
            <ResultRow label="Teatime" state={teaDraws} index={2} />
          </div>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <StatCard
          label="Avg hits (incl. booster)"
          value={cmp ? cmp.avgHits.toFixed(3) : '—'}
          hint={
            cmp
              ? `95% CI ${cmp.avgHitsCi95[0].toFixed(3)}–${cmp.avgHitsCi95[1].toFixed(3)} · ${cmp.testedDraws} walk-forward draws`
              : 'No walk-forward data yet'
          }
          icon={<TrendingUp size={17} />}
          tone="mint"
        />
        <StatCard
          label="Best line"
          value={overall ? `${overall.bestHits}` : '—'}
          hint="Most matches (main + booster) in a single line"
          icon={<Target size={17} />}
          tone="gold"
        />
        <StatCard
          label="Expected by chance"
          value={CHANCE.expectedAvgHits.toFixed(3)}
          hint={
            cmp
              ? `95% range ${cmp.chanceAvgHitsBand95[0].toFixed(3)}–${cmp.chanceAvgHitsBand95[1].toFixed(3)} for a random line`
              : `A random line averages ${CHANCE.expectedAvgHits.toFixed(3)} hits (main + booster)`
          }
          icon={<Sparkles size={17} />}
          tone="sky"
        />
      </div>

      <Card>
        <PanelHeader
          title="Hit probabilities & confidence"
          subtitle="Walk-forward performance of the live engine vs pure chance"
          right={<TrendingUp size={16} className="text-[var(--text-3)]" />}
        />
        {performance.loading ? (
          <Spinner label="Measuring walk-forward performance…" />
        ) : performance.error ? (
          <p className="px-5 py-4 text-[12.5px] text-[var(--coral)]">{performance.error}</p>
        ) : !overall ? (
          <EmptyState title="No performance data yet" description="Walk-forward results appear once draws are recorded." />
        ) : (
          <div className="p-5">
            <ChancePanel metrics={overall} />
          </div>
        )}
      </Card>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <PanelHeader
            title="Prediction history"
            subtitle="Most recent Lunchtime predictions"
            right={
              <Link href="/app/history" className="text-[12.5px] font-medium text-[var(--gold)]">
                View all
              </Link>
            }
          />
          {history.loading ? (
            <Spinner />
          ) : history.error || !history.data?.predictions?.length ? (
            <EmptyState title="No prediction history yet" description="History appears as predictions are generated." />
          ) : (
            <div className="divide-y divide-[var(--line)]">
              {history.data.predictions.map((p) => (
                <div key={p.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
                  <div>
                    <p className="text-[12.5px] font-medium text-[var(--text)]">{formatDate(p.predictionDate)}</p>
                    <p className="text-[11px] text-[var(--text-3)]">Engine line</p>
                  </div>
                  <Balls main={p.predictedMain} booster={p.predictedBooster} size="sm" />
                  <Badge tone={p.mainHits == null ? 'neutral' : totalHits(p) >= 2 ? 'mint' : 'neutral'}>
                    {p.mainHits == null ? 'Pending' : `${totalHits(p)} hits`}
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card>
          <PanelHeader title="Your plan" subtitle="Subscription status" right={<BarChart3 size={16} className="text-[var(--text-3)]" />} />
          <div className="px-5 py-5">
            <p className="display text-[24px] font-semibold capitalize">{profile?.plan_id ?? 'free'}</p>
            <p className="mt-1 text-[12.5px] text-[var(--text-3)]">
              {(profile?.plan_id ?? 'free') === 'free'
                ? 'Free plan · basic features'
                : 'Active subscription'}
            </p>
            <div className="mt-5 flex flex-col gap-2">
              <Link href="/app/subscription">
                <Button variant="secondary" block>
                  Manage subscription
                </Button>
              </Link>
              <Link href="/app/plans">
                <Button block>Upgrade plan</Button>
              </Link>
            </div>
          </div>
        </Card>
      </div>

      {/* Stuck predictions — pending predictions whose flip-flop source draw
          hasn't been recorded yet (e.g. Teatime awaiting that day's Lunchtime). */}
      {stuck.loading ? (
        <Card>
          <Spinner label="Checking for stuck predictions…" />
        </Card>
      ) : !stuck.data?.predictions?.length ? null : (
        <Card>
          <PanelHeader
            title="Stuck predictions"
            subtitle="Pending predictions awaiting a source draw that hasn't been recorded yet"
            right={<AlertTriangle size={16} className="text-[var(--gold)]" />}
          />
          <div className="divide-y divide-[var(--line)]">
            {stuck.data.predictions.map((p) => (
              <div key={p.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
                <div>
                  <p className="text-[12.5px] font-medium text-[var(--text)]">
                    {p.drawType === 'lunchtime' ? 'Lunchtime' : 'Teatime'} · {formatDate(p.predictionDate)}
                  </p>
                  <p className="text-[11px] text-[var(--text-3)]">
                    Source required:{' '}
                    <span className="mono text-[var(--text-2)]">
                      {p.drawType === 'teatime' ? 'LUNCH' : 'TEA'} {formatDate(p.predictionDate)}
                    </span>
                  </p>
                </div>
                <Badge tone="neutral">Awaiting source</Badge>
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}
