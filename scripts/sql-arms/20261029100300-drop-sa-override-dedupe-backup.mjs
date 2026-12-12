// scripts/sql-arms/20261029100300-drop-sa-override-dedupe-backup.mjs
// M4: drop the one-off dedupe backup table (155 rows on prod 2026-10-29). Proves: the table is gone and live overrides are untouched; the
// unique index that makes the dedupe lasting is required before the drop; an object that depends on the backup stops the drop (no CASCADE);
// from zero (table never existed) it is a no-op; replay twice is safe.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { slice, id, assert } from './lib/kit.mjs'
// first line to the closing $m4$ line = the whole file but its final newline; going through kit's slice() is what lets the cache tracer see the kit read run at import
const payload = slice('supabase/migrations/20261029100300_drop_sa_override_dedupe_backup.sql', '-- M4 (SA payroll follow-ups', 'END $m4$;')
const BACKUP = 'public.sa_payroll_cell_overrides_dedupe_backup_20261002'
const fixture = `
CREATE TABLE public.sa_payroll_cell_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), payroll_dmc_id uuid NOT NULL, cell_date date NOT NULL, cell_hour_start time NOT NULL,
  override_value text NOT NULL);
CREATE UNIQUE INDEX sa_payroll_cell_overrides_cell_key ON public.sa_payroll_cell_overrides (payroll_dmc_id, cell_date, cell_hour_start);
INSERT INTO public.sa_payroll_cell_overrides (payroll_dmc_id, cell_date, cell_hour_start, override_value) VALUES
  ('${id(501)}', '2026-05-02', '08:00', 'A'), ('${id(501)}', '2026-05-02', '09:00', 'B');
CREATE TABLE ${BACKUP} (LIKE public.sa_payroll_cell_overrides, backed_up_at timestamptz NOT NULL DEFAULT now());
INSERT INTO ${BACKUP} (id, payroll_dmc_id, cell_date, cell_hour_start, override_value) VALUES ('${id(900)}', '${id(501)}', '2026-05-02', '08:00', 'OLD');
`
const gone = assert(`to_regclass('${BACKUP}') IS NULL`, 'backup table still exists')
const liveKept = assert(`(SELECT count(*) FROM public.sa_payroll_cell_overrides) = 2`, 'live overrides changed')
export default {
  fixture,
  payload,
  arms: [
    { name: 'pre-fix: the backup table is there', payload: 'SELECT 1;', check: gone, expectError: 'backup table still exists' },
    { name: 'the table is dropped and the live overrides are untouched', check: gone + liveKept, expect: 'pass' },
    { name: 'the unique index is still there afterwards', check: assert(`to_regclass('public.sa_payroll_cell_overrides_cell_key') IS NOT NULL`, 'unique index missing'), expect: 'pass' },
    { name: 'refuses to drop when the unique index is missing', setup: 'DROP INDEX public.sa_payroll_cell_overrides_cell_key;', expectError: '20261029100300: unique index missing' },
    { name: 'an object that depends on the backup stops the drop (no CASCADE)', setup: `CREATE VIEW public.v_backup_dep AS SELECT id FROM ${BACKUP};`, expectError: 'depend on it' },
    { name: 'from zero (the table never existed) it is a no-op', setup: `DROP TABLE ${BACKUP};`, check: gone + liveKept, expect: 'pass' },
    { name: 'idempotent: applying twice is safe', payload: payload + '\n' + payload, check: gone + liveKept, expect: 'pass' },
  ],
}
