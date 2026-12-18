import { useEffect, useState } from 'react';
import { Link } from 'wouter';
import {
  ArrowRight,
  BarChart3,
  Check,
  Clock3,
  Database,
  History,
  LineChart,
  Lock,
  Moon,
  RotateCcw,
  Rocket,
  ShieldCheck,
  Sparkles,
  Sun,
  Target,
  TrendingUp,
} from 'lucide-react';
import { Badge, Button, Card } from '@/components/ui';
import { api, type Draw, type DrawType } from '@/lib/api';
import { formatDate } from '@/lib/useAsync';
import { FALLBACK_PLANS, fetchPlans, formatPrice, type Plan } from '@/lib/plans';
import { useAuth } from '@/lib/auth';

const steps = [
  { icon: Database, title: 'Historical UK49s data', text: 'Every validated Lunchtime and Teatime draw, collected and de-duplicated.' },
  { icon: BarChart3, title: 'Statistical analysis', text: 'Frequency and recency-gap scoring is computed over a half-life weighted window.' },
  { icon: LineChart, title: 'Model processing', text: 'A hot/overdue blend, tuned by a walk-forward optimizer, ranks every number.' },
  { icon: Target, title: 'Prediction generation', text: 'Four main numbers plus a booster, generated per session with a balance filter.' },
  { icon: TrendingUp, title: 'Performance tracking', text: 'Predictions are matched to results and scored — including when the model is at chance.' },
];

const features = [
  { icon: Sun, title: 'Lunchtime predictions', text: 'Dedicated 12:30 model and history.' },
  { icon: Moon, title: 'Teatime predictions', text: 'A completely separate 17:49 model.' },
  { icon: Database, title: 'Historical analysis', text: 'Browse and export validated draws.' },
  { icon: LineChart, title: 'Backtesting', text: 'Walk-forward validation against real baselines.' },
  { icon: BarChart3, title: 'Model analytics', text: 'See what drives each ranking.' },
  { icon: History, title: 'Prediction history', text: 'An immutable record of every call.' },
  { icon: TrendingUp, title: 'Performance statistics', text: 'Honest, out-of-sample metrics.' },
];

function LottoBall({
  number,
  booster = false,
  index,
  revealKey,
}: {
  number: number;
  booster?: boolean;
  index: number;
  revealKey: string;
}) {
  return (
    <span
      key={`${revealKey}-${booster ? 'b' : 'm'}-${index}`}
      className="lotto-ball-wrap"
      style={{ animationDelay: `${0.15 + index * 0.34}s` }}
    >
      <span className={`lotto-ball ${booster ? 'lotto-ball-booster' : ''}`} aria-label={`${booster ? 'Booster' : 'Ball'} ${number}`}>
        <span className="relative z-10">{String(number).padStart(2, '0')}</span>
      </span>
    </span>
  );
}

function LiveDrawCard() {
  const [drawType, setDrawType] = useState<DrawType>('lunchtime');
  const [draws, setDraws] = useState<Record<DrawType, Draw | null>>({
    lunchtime: null,
    teatime: null,
  });
  const [loading, setLoading] = useState(true);
  const [replay, setReplay] = useState(0);

  useEffect(() => {
    let active = true;
    const loadDraws = () =>
      Promise.all([
        api.getLatestDraws('lunchtime', 1).catch(() => null),
        api.getLatestDraws('teatime', 1).catch(() => null),
      ]).then(([lunchRes, teaRes]) => {
        if (!active) return;
        setDraws((prev) => ({
          lunchtime: lunchRes?.draws?.[0] ?? prev.lunchtime,
          teatime: teaRes?.draws?.[0] ?? prev.teatime,
        }));
        setLoading(false);
      });
    void loadDraws();
    const poll = setInterval(loadDraws, 60_000);
    return () => {
      active = false;
      clearInterval(poll);
    };
  }, []);

  const draw = draws[drawType];
  const isLunch = drawType === 'lunchtime';
  const label = isLunch ? 'Lunchtime' : 'Teatime';
  const time = isLunch ? '12:30' : '17:49';
  const revealKey = draw
    ? `${drawType}-${draw.drawDate}-${draw.mainNumbers.join(',')}-${draw.boosterBall}-${replay}`
    : `${drawType}-${replay}`;

  return (
    <Card className="w-full p-5 shadow-2xl">
      <div className="flex items-center justify-between gap-3">
        <span className="eyebrow">Latest draw</span>
        <Badge tone="mint">
          <span className="live-dot" /> Official result
        </Badge>
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-full border border-[var(--line-2)] bg-[var(--surface-2)] p-1">
          {(['lunchtime', 'teatime'] as DrawType[]).map((session) => {
            const active = drawType === session;
            return (
              <button
                key={session}
                type="button"
                onClick={() => setDrawType(session)}
                className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-semibold transition ${
                  active
                    ? 'bg-[var(--gold)] text-[#17130a]'
                    : 'text-[var(--text-3)] hover:text-[var(--text)]'
                }`}
              >
                {session === 'lunchtime' ? <Sun size={13} /> : <Moon size={13} />}
                {session === 'lunchtime' ? 'Lunchtime' : 'Teatime'}
              </button>
            );
          })}
        </div>
        <div className="text-right">
          <p className="text-[13px] font-semibold text-[var(--text)]">
            {draw ? formatDate(draw.drawDate) : loading ? 'Loading…' : '—'}
          </p>
          <p className="text-[11px] text-[var(--text-3)]">
            {label} · {time}
          </p>
        </div>
      </div>

      <div className="lotto-stage relative mt-4 overflow-hidden rounded-2xl px-4 py-6 sm:px-6">
        <div className="relative flex items-center justify-center">
          <span className="eyebrow tracking-[0.18em]">
            {label} draw · 6 main numbers + booster
          </span>
        </div>

        {loading && !draw ? (
          <div className="relative mt-6 flex flex-wrap items-center justify-center gap-1.5 sm:gap-2.5">
            {Array.from({ length: 6 }, (_, i) => (
              <span key={i} className="lotto-ball lotto-ball-empty" />
            ))}
          </div>
        ) : !draw ? (
          <div className="relative py-10 text-center text-[12px] text-[var(--text-3)]">
            Latest draw results are unavailable right now.
          </div>
        ) : (
          <>
            <div className="relative mt-6 flex flex-wrap items-center justify-center gap-1.5 sm:gap-2.5">
              {draw.mainNumbers.map((n, index) => (
                <LottoBall key={`${revealKey}-m-${index}`} number={n} index={index} revealKey={revealKey} />
              ))}
            </div>
            <div className="lotto-track mx-auto mt-5 w-2/3" />
            <div className="relative mt-4 flex items-center justify-center gap-3">
              <span className="eyebrow">Booster</span>
              <LottoBall
                key={`${revealKey}-b`}
                number={draw.boosterBall}
                booster
                index={6}
                revealKey={revealKey}
              />
              <span className="eyebrow">Ball</span>
            </div>
          </>
        )}
      </div>

      <div className="mt-3 flex items-center justify-between gap-3 px-1">
        <p className="text-[11px] text-[var(--text-3)]">
          Real, verified UK49s results — revealed ball by ball.
        </p>
        <button
          type="button"
          onClick={() => setReplay((value) => value + 1)}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--line-2)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-2)] transition hover:border-[var(--gold)]/50 hover:text-[var(--text)]"
          aria-label="Replay draw animation"
        >
          <RotateCcw size={12} /> Replay
        </button>
      </div>
    </Card>
  );
}

export default function Landing() {
  const [plans, setPlans] = useState<Plan[]>(FALLBACK_PLANS);
  const { session } = useAuth();

  useEffect(() => {
    let active = true;
    fetchPlans().then((p) => active && setPlans(p));
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="min-h-screen bg-[var(--ink)] text-[var(--text)]">
      <header className="sticky top-0 z-30 border-b border-[var(--line)] bg-[var(--ink)]/80 backdrop-blur-xl">
        <div className="mx-auto flex h-16 w-full max-w-[1180px] items-center gap-4 px-4 sm:px-6">
          <Link href="/" className="flex items-center gap-2.5">
            <span className="grid h-9 w-9 place-items-center rounded-xl bg-[var(--gold)] text-[15px] font-bold text-[#17130a]">
              49
            </span>
            <span className="display text-[15px] font-semibold">49S Predictor</span>
          </Link>
          <nav className="ml-6 hidden items-center gap-1 md:flex">
            <a className="nav-link" href="#how">How it works</a>
            <a className="nav-link" href="#features">Features</a>
            <a className="nav-link" href="#pricing">Pricing</a>
          </nav>
          <div className="ml-auto flex items-center gap-2">
            {session ? (
              <Link href="/app">
                <Button size="sm">
                  Open app <ArrowRight size={15} />
                </Button>
              </Link>
            ) : (
              <>
                <Link href="/auth">
                  <Button variant="ghost" size="sm">
                    Sign in
                  </Button>
                </Link>
                <Link href="/auth?mode=signup">
                  <Button size="sm">Get Started</Button>
                </Link>
              </>
            )}
          </div>
        </div>
      </header>

      {/* Hero */}
      <section className="app-gradient relative overflow-hidden border-b border-[var(--line)]">
        <div className="mx-auto grid w-full max-w-[1180px] items-center gap-12 px-4 py-16 sm:px-6 lg:grid-cols-[1.05fr_0.95fr] lg:py-24">
          <div className="fade-up">
            <Badge tone="gold">
              <Sparkles size={12} /> Statistical prediction platform
            </Badge>
            <h1 className="mt-5 text-[40px] font-semibold leading-[1.05] tracking-[-0.03em] sm:text-[56px]">
              Predict smarter.
              <br />
              <span className="text-[var(--gold)]">Analyze deeper.</span>
            </h1>
            <p className="mt-5 max-w-xl text-[15px] leading-relaxed text-[var(--text-2)]">
              49S Predictor turns years of historical UK49s results into analytical predictions.
              Statistical models, walk-forward backtesting and transparent performance tracking —
              for both Lunchtime and Teatime sessions.
            </p>
            <div className="mt-7 flex flex-wrap gap-3">
              <Link href="/auth?mode=signup">
                <Button size="lg">
                  Get Started <ArrowRight size={16} />
                </Button>
              </Link>
              <Link href="/app/predictions">
                <Button variant="secondary" size="lg">
                  View Predictions
                </Button>
              </Link>
            </div>
            <div className="mt-8 flex flex-wrap gap-x-6 gap-y-2 text-[12.5px] text-[var(--text-3)]">
              <span className="inline-flex items-center gap-2">
                <ShieldCheck size={15} className="text-[var(--mint)]" /> Honest, out-of-sample metrics
              </span>
              <span className="inline-flex items-center gap-2">
                <Lock size={15} className="text-[var(--sky)]" /> Secure accounts
              </span>
              <span className="inline-flex items-center gap-2">
                <Clock3 size={15} className="text-[var(--gold)]" /> Two sessions daily
              </span>
            </div>
          </div>
          <div className="fade-up">
            <LiveDrawCard />
          </div>
        </div>
      </section>

      {/* How it works */}
      <section id="how" className="border-b border-[var(--line)] py-16">
        <div className="mx-auto w-full max-w-[1180px] px-4 sm:px-6">
          <span className="eyebrow">How it works</span>
          <h2 className="mt-2 max-w-2xl text-[28px] font-semibold tracking-[-0.02em]">
            From raw results to a ranked prediction
          </h2>
          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            {steps.map((step, index) => {
              const Icon = step.icon;
              return (
                <Card key={step.title} className="card-hover p-5">
                  <div className="flex items-center justify-between">
                    <span className="grid h-10 w-10 place-items-center rounded-xl bg-[var(--surface-3)] text-[var(--gold)]">
                      <Icon size={18} />
                    </span>
                    <span className="mono text-[12px] text-[var(--text-3)]">0{index + 1}</span>
                  </div>
                  <h3 className="mt-4 text-[14.5px] font-semibold">{step.title}</h3>
                  <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--text-2)]">{step.text}</p>
                </Card>
              );
            })}
          </div>
        </div>
      </section>

      {/* Features */}
      <section id="features" className="border-b border-[var(--line)] py-16">
        <div className="mx-auto w-full max-w-[1180px] px-4 sm:px-6">
          <span className="eyebrow">Features</span>
          <h2 className="mt-2 text-[28px] font-semibold tracking-[-0.02em]">Everything in one platform</h2>
          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {features.map((feature) => {
              const Icon = feature.icon;
              return (
                <div key={feature.title} className="card-2 p-5">
                  <Icon size={18} className="text-[var(--gold)]" />
                  <h3 className="mt-3 text-[14px] font-semibold">{feature.title}</h3>
                  <p className="mt-1.5 text-[12.5px] text-[var(--text-2)]">{feature.text}</p>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Pricing */}
      <section id="pricing" className="border-b border-[var(--line)] py-16">
        <div className="mx-auto w-full max-w-[1180px] px-4 sm:px-6">
          <span className="eyebrow">Pricing</span>
          <h2 className="mt-2 text-[28px] font-semibold tracking-[-0.02em]">Simple, flexible plans</h2>
          <p className="mt-2 max-w-xl text-[13.5px] text-[var(--text-2)]">
            Start free. Upgrade any time — plans are managed centrally and can change without an app update.
          </p>
          <div className="mt-10 grid gap-4 lg:grid-cols-3">
            {plans.map((plan) => {
              const highlight = plan.id === 'pro';
              return (
                <Card
                  key={plan.id}
                  className={`relative p-6 ${highlight ? 'border-[var(--gold)]/60' : ''}`}
                >
                  {highlight ? (
                    <span className="absolute -top-3 left-6">
                      <Badge tone="gold">
                        <Rocket size={12} /> Most popular
                      </Badge>
                    </span>
                  ) : null}
                  <h3 className="display text-[18px] font-semibold">{plan.name}</h3>
                  <p className="mt-1 text-[12.5px] text-[var(--text-3)]">{plan.tagline}</p>
                  <div className="mt-5 flex items-end gap-1.5">
                    <span className="display text-[34px] font-semibold">
                      {formatPrice(plan.price_cents, plan.currency)}
                    </span>
                    {plan.price_cents > 0 ? (
                      <span className="pb-1 text-[12.5px] text-[var(--text-3)]">/{plan.interval}</span>
                    ) : null}
                  </div>
                  <ul className="mt-5 space-y-2.5">
                    {plan.features.map((feature) => (
                      <li key={feature} className="flex items-start gap-2.5 text-[12.5px] text-[var(--text-2)]">
                        <Check size={15} className="mt-0.5 shrink-0 text-[var(--mint)]" />
                        {feature}
                      </li>
                    ))}
                  </ul>
                  <Link href="/auth?mode=signup" className="mt-6 block">
                    <Button variant={highlight ? 'primary' : 'secondary'} block>
                      {plan.price_cents === 0 ? 'Start free' : `Choose ${plan.name}`}
                    </Button>
                  </Link>
                </Card>
              );
            })}
          </div>
        </div>
      </section>

      {/* Disclaimer + footer */}
      <section className="py-14">
        <div className="mx-auto w-full max-w-[1180px] px-4 sm:px-6">
          <Card className="flex flex-col gap-3 p-6 sm:flex-row sm:items-center">
            <ShieldCheck size={22} className="text-[var(--gold)]" />
            <p className="text-[12.5px] leading-relaxed text-[var(--text-2)]">
              <strong className="text-[var(--text)]">Important:</strong> UK49s draws are random.
              49S Predictor produces statistical analysis of historical data — it does not and cannot
              guarantee outcomes. All metrics shown are real and unedited, including when the model
              performs at or below chance. Play responsibly.
            </p>
          </Card>
        </div>
        <footer className="mx-auto mt-12 flex w-full max-w-[1180px] flex-col gap-3 border-t border-[var(--line)] px-4 pt-8 text-[12px] text-[var(--text-3)] sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <span>© {new Date().getFullYear()} 49S Predictor. Statistical analysis platform.</span>
          <span>Not affiliated with any lottery operator.</span>
        </footer>
      </section>
    </div>
  );
}