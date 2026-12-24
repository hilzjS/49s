-- 0004: record why a tuning candidate was applied (manual approval or the
-- auto-drought trigger). Applied only to the tuning_runs table.
ALTER TABLE tuning_runs ADD COLUMN IF NOT EXISTS applied_reason text;
