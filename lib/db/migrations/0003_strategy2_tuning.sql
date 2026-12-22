-- Strategy 2 auto-tuner (suggest-only). Each row is one evaluation pass over
-- the same search/OOS windows as the 4+ hit tail search, plus the ensemble
-- (Strategy 2) candidate. The live config is never written from this table —
-- a suggestion applies only after owner approval, recorded in applied_*.
CREATE TABLE IF NOT EXISTS tuning_runs (
  id SERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  live_mode TEXT NOT NULL,
  live_weights JSONB NOT NULL,
  search_start DATE,
  search_end DATE,
  search_tested INT NOT NULL DEFAULT 0,
  oos_start DATE,
  oos_end DATE,
  oos_tested INT NOT NULL DEFAULT 0,
  candidates JSONB NOT NULL DEFAULT '[]'::jsonb,
  recommendation JSONB NOT NULL DEFAULT '{}'::jsonb,
  applied_candidate TEXT,
  applied_label TEXT,
  applied_at TIMESTAMPTZ
);
