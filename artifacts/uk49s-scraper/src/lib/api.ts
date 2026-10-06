// Typed client for the 49S Predictor API (Express server, proxied under /api).
// This module only *consumes* the API — it contains no scraping, prediction or
// database logic.

export type DrawType = 'lunchtime' | 'teatime';

const ADMIN_KEY_STORAGE = '49s_admin_key';

export function getAdminKey(): string {
  try {
    return localStorage.getItem(ADMIN_KEY_STORAGE) ?? '';
  } catch {
    return '';
  }
}

export function setAdminKey(key: string): void {
  try {
    if (key) localStorage.setItem(ADMIN_KEY_STORAGE, key);
    else localStorage.removeItem(ADMIN_KEY_STORAGE);
  } catch {
    // ignore storage errors
  }
}

/** Error carrying the HTTP status so callers can distinguish "not yet
 *  generated" (404) from a genuine failure. */
export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!response.ok) {
    const message =
      data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `Request failed (${response.status})`;
    throw new ApiError(message, response.status);
  }
  return data as T;
}

function get<T>(path: string): Promise<T> {
  return request<T>(path);
}

function adminPost<T>(path: string, body: unknown): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const key = getAdminKey();
  if (key) headers['x-admin-key'] = key;
  return request<T>(path, { method: 'POST', headers, body: JSON.stringify(body) });
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DrawSummary {
  drawType: DrawType;
  totalDraws: number;
  earliestDate: string | null;
  latestDate: string | null;
  yearCounts: { year: number; count: number }[];
  missingDates: string[];
  duplicateCount: number;
  validationErrors: number;
}

export interface DataSummary {
  success: boolean;
  lunchtime: DrawSummary;
  teatime: DrawSummary;
  totalLunchDraws: number;
  totalTeaDraws: number;
}

export interface Draw {
  drawDate: string;
  drawType?: DrawType;
  mainNumbers: number[];
  boosterBall: number;
  validationStatus?: string;
  sourceUrl?: string | null;
}

export interface DrawsResponse {
  success: boolean;
  drawType: DrawType;
  count: number;
  draws: Draw[];
}

export interface Prediction {
  id: number;
  drawType: DrawType;
  predictionDate: string;
  predictedMain: number[];
  predictedBooster: number;
  modelConfigId: number | null;
  trainingCutoff: string;
  status: string;
  mainHits: number | null;
  boosterHit: boolean | null;
  actualMain: number[] | null;
  actualBooster: number | null;
  createdAt: string;
  /** "superhybrid" for flip-flop calls; null for legacy rows. */
  strategy: string | null;
  /** For a flip-flop call: the source draw's session and date. */
  sourceSession: DrawType | null;
  sourceDate: string | null;
}

/** The SuperHybrid strategy's eight configurable weights. */
export interface SuperHybridWeights {
  existingModel: number;
  crossSession: number;
  frequency: number;
  recency: number;
  gap: number;
  pair: number;
  flipFlop: number;
  pattern: number;
}

export interface SuperHybridConfig {
  id: number | null;
  drawType: DrawType;
  strategy: 'superhybrid';
  version: string;
  weights: SuperHybridWeights;
  lookback: number;
  createdAt: string | null;
}

export interface SuperHybridSource {
  drawType: DrawType;
  draw_date: string;
  draw_time: string;
  numbers: number[];
  bonus_numbers: number[];
}

export interface SuperHybridLivePrediction {
  /** The flip-flop target session — the opposite of the latest draw's session. */
  drawType: DrawType;
  targetDate: string;
  source: SuperHybridSource;
  numbers: number[];
  bonus_numbers: number[];
  confidence: number;
  contributions: SuperHybridWeights;
  version: string;
  modelConfigId: number | null;
  sourceLabel: string;
  /** The complete flip-flop step (latest draw → opposite next draw). */
  cycle: { sourceSession: DrawType; sourceDate: string; targetSession: DrawType; targetDate: string };
  /** `${targetDate}|${targetSession}` — the natural dedupe key for this step. */
  cycleKey: string;
}

export interface SuperHybridSessionMetrics {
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
  /** 2+ hit rate. */
  rate2Plus: number;
  /** 3+ hit rate. */
  rate3Plus: number;
  /** Zero-hit rate. */
  zeroHitRate: number;
}

export interface SuperHybridRun {
  target_date: string;
  target_session: DrawType;
  source_session: DrawType;
  source_date: string;
  source_numbers: number[];
  predicted: number[];
  predicted_booster: number;
  actual: number[];
  actual_booster: number;
  mainHits: number;
  boosterHit: boolean;
  confidence: number;
  contributions: SuperHybridWeights;
  randomHits: number;
  frequencyHits: number;
  randomBoosterHit: boolean;
  frequencyBoosterHit: boolean;
}

export interface SuperHybridReport {
  strategy: 'superhybrid';
  version: string;
  weights: SuperHybridWeights;
  testedDraws: number;
  historyPerRun: number;
  linesPerDraw: number;
  overall: SuperHybridSessionMetrics;
  bySession: Record<DrawType, SuperHybridSessionMetrics>;
  directions: { lunchToTea: SuperHybridSessionMetrics; teaToLunch: SuperHybridSessionMetrics };
  diagnostics: { component: keyof SuperHybridWeights; average: number }[];
  examples: { lunchToTea: SuperHybridRun | null; teaToLunch: SuperHybridRun | null };
  runs: SuperHybridRun[];
}

export interface SuperHybridModelMeta {
  strategy: string;
  version: string;
  modelConfigId: number | null;
  lookback: number;
  targetSession: DrawType | 'both';
  sourceSession: string;
}

/** Extended SuperHybrid config with direction-specific weights and conditional flip-flop. */
export interface SuperHybridExtendedConfig {
  version: string;
  weights: SuperHybridWeights;
  directionWeights: {
    LUNCH_TO_TEA: SuperHybridWeights;
    TEA_TO_LUNCH: SuperHybridWeights;
  };
  flipFlopStrength: number;
  enableFlipFlop: boolean;
  optimizationScore: {
    bonus2: number;
    bonus3: number;
    bonus4: number;
    penalty0: number;
  };
}

export interface AblationConfig {
  config: string;
  label: string;
  enabled: (keyof SuperHybridWeights)[];
  metrics: SuperHybridSessionMetrics;
}

export interface AblationReport {
  configs: AblationConfig[];
  best: string;
  bestScore: number;
}

export interface WalkForwardPhase {
  name: 'TRAIN' | 'OPTIMIZE' | 'VALIDATE' | 'FREEZE' | 'OOS_TEST';
  startDate: string;
  endDate: string;
  testedDraws: number;
  metrics: SuperHybridSessionMetrics;
  optimizationScore: number;
}

export interface WalkForwardReport {
  phases: WalkForwardPhase[];
  frozenConfig: SuperHybridExtendedConfig;
  oosMetrics: SuperHybridSessionMetrics;
  oosOptimizationScore: number;
}

export interface ComponentDiagnostic {
  component: keyof SuperHybridWeights;
  avgContribution: number;
  oosImpact: number;
}

export interface DiagnosticsReport {
  componentImpact: ComponentDiagnostic[];
  ablation: AblationReport;
}

export interface ScrapeRun {
  id: number;
  drawType: DrawType;
  year: number;
  sourceUrl: string | null;
  urlsRequested: number;
  recordsDiscovered: number;
  recordsAccepted: number;
  duplicatesRemoved: number;
  recordsRejected: number;
  parsingErrors: number;
  failedUrls: string[] | null;
  validationErrors: string[] | null;
  success: boolean;
  fromCache: boolean;
  startedAt: string;
  completedAt: string | null;
}

export interface ScraperHealth {
  status: string;
  service: string;
  cacheEntries: number;
  lastScrapeAt: string | null;
}

export interface IngestionResult {
  success: boolean;
  lunchtime: { imported: number; skipped: number; rejected: number; success: boolean };
  teatime: { imported: number; skipped: number; rejected: number; success: boolean };
  totalImported: number;
  totalSkipped: number;
  totalRejected: number;
}

// ---------------------------------------------------------------------------
// Read endpoints (public)
// ---------------------------------------------------------------------------

export const api = {
  getDataSummary: () => get<DataSummary>('/api/data/summary'),
  getLatestDraws: (drawType: DrawType, limit = 12) =>
    get<DrawsResponse>(`/api/data/latest/${drawType}?limit=${limit}`),
  getScrapeRuns: (drawType?: DrawType, limit = 50) =>
    get<{ success: boolean; count: number; scrapeRuns: ScrapeRun[] }>(
      `/api/data/scrape-runs?limit=${limit}${drawType ? `&drawType=${drawType}` : ''}`,
    ),
  getScraperHealth: () => get<ScraperHealth>('/api/health'),

  getLatestPrediction: (drawType: DrawType) =>
    get<{ success: boolean; prediction: Prediction }>(`/api/predictions/latest/${drawType}`),
  getPredictionHistory: (drawType: DrawType, limit = 50) =>
    get<{ success: boolean; count: number; statsSince?: string | null; predictions: Prediction[] }>(
      `/api/predictions/history/${drawType}?limit=${limit}`,
    ),
  getStuckPredictions: () =>
    get<{ success: boolean; count: number; predictions: Prediction[] }>('/api/predictions/stuck'),

  getSuperHybridConfig: (drawType: DrawType) =>
      get<{ success: boolean; config: SuperHybridConfig }>(`/api/superhybrid/config/${drawType}`),
  
    // Returns the active model configuration for a draw type
    getActiveModel: (drawType: DrawType) =>
      get<{ success: boolean; model: SuperHybridConfig }>(`/api/superhybrid/config/${drawType}`),
  getSuperHybridExtendedConfig: (drawType: DrawType) =>
    get<{ success: boolean; config: SuperHybridExtendedConfig }>(`/api/superhybrid/config/extended/${drawType}`),
  // The live flip-flop call: the latest draw determines the opposite target.
  getSuperHybridPrediction: () =>
    get<{ success: boolean; prediction?: SuperHybridLivePrediction; error?: string }>(
      '/api/superhybrid/prediction',
    ),
  generatePrediction: (body: { drawType: DrawType; userId: string }) =>
      request<{ success: boolean; prediction?: Prediction; error?: string }>(
        '/api/predictions/generate',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      ),
  runSuperHybridBacktest: (body: {
    drawType?: DrawType | null;
    startDate?: string;
    endDate?: string;
    maxTests?: number;
    weights?: Partial<SuperHybridWeights>;
  }) =>
    adminPost<{ success: boolean; model: SuperHybridModelMeta; report: SuperHybridReport; message?: string }>(
      '/api/superhybrid/backtest',
      body,
    ),
  runAblationBacktest: (body: {
    drawType?: DrawType | null;
    startDate?: string;
    endDate?: string;
    maxTests?: number;
    weights?: Partial<SuperHybridWeights>;
  }) =>
    adminPost<{ success: boolean; report: AblationReport }>('/api/superhybrid/ablation', body),
  runWalkForwardValidation: (body: {
    drawType?: DrawType | null;
    startDate?: string;
    endDate?: string;
    maxTests?: number;
    walkForwardWindow?: number;
    weights?: Partial<SuperHybridWeights>;
  }) =>
    adminPost<{ success: boolean; report: WalkForwardReport }>('/api/superhybrid/walk-forward', body),
  getSuperHybridDiagnostics: (drawType: DrawType) =>
    adminPost<{ success: boolean; diagnostics: DiagnosticsReport }>('/api/superhybrid/diagnostics', {
      drawType,
    }),

  // -------------------------------------------------------------------------
  // Admin write endpoints (require the server-side ADMIN_API_KEY)
  // -------------------------------------------------------------------------
  ingest: (body: {
    drawType?: DrawType | 'both' | 'latest';
    year?: number;
    startYear?: number;
    endYear?: number;
    forceRefresh?: boolean;
  }) => adminPost<Record<string, unknown>>('/api/data/ingest', body),
  getDataQuality: () => get<{ success: boolean } & Record<string, unknown>>('/api/data/quality'),
};

// ---------------------------------------------------------------------------
// Backtest result types (SuperHybrid only)
// ---------------------------------------------------------------------------

export interface SuperHybridBacktest {
  id: number;
  drawType: DrawType;
  completedAt: string;
  testPeriod: { startDate: string; endDate: string };
  totalPredictions: number;
  avgHits: number;
  bestHits: number;
  fourHitRate: number;
  boosterRate: number;
  randomBaseline: number;
  hitDistribution: { hits: number; lines: number; pct: number }[];
}

export interface SuperHybridBacktestHistoryItem {
  id: number;
  drawType: DrawType;
  completedAt: string;
  testPeriod: { startDate: string; endDate: string };
  totalPredictions: number;
  avgHits: number;
  bestHits: number;
  fourHitRate: number;
  randomBaseline: number;
}

export interface SuperHybridBacktestResponse {
  success: boolean;
  backtest: SuperHybridBacktest;
}

export interface SuperHybridBacktestHistoryResponse {
  success: boolean;
  backtests: SuperHybridBacktestHistoryItem[];
}

export interface SuperHybridAblationResponse {
  success: boolean;
  report: AblationReport;
}

export interface SuperHybridWalkForwardResponse {
  success: boolean;
  report: WalkForwardReport;
}

export interface SuperHybridDiagnosticsResponse {
  success: boolean;
  diagnostics: DiagnosticsReport;
}

// ---------------------------------------------------------------------------
// Backtest read endpoints (admin-only)
// ---------------------------------------------------------------------------

export const backtestApi = {
  getBacktestLatest: (drawType: DrawType) =>
    adminPost<SuperHybridBacktestResponse>(`/api/superhybrid/backtest/latest/${drawType}`),
  getBacktestHistory: (drawType: DrawType, limit = 50) =>
    adminPost<SuperHybridBacktestHistoryResponse>(`/api/superhybrid/backtest/history/${drawType}?limit=${limit}`),
  getAblation: (body: { drawType?: DrawType | null; startDate?: string; endDate?: string; maxTests?: number; weights?: Partial<SuperHybridWeights> }) =>
    adminPost<SuperHybridAblationResponse>('/api/superhybrid/ablation', body),
  getWalkForward: (body: { drawType?: DrawType | null; startDate?: string; endDate?: string; maxTests?: number; weights?: Partial<SuperHybridWeights> }) =>
    adminPost<SuperHybridWalkForwardResponse>('/api/superhybrid/walk-forward', body),
  getDiagnostics: (body: { drawType?: DrawType | null }) =>
    adminPost<SuperHybridDiagnosticsResponse>('/api/superhybrid/diagnostics', body),
};

export function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
