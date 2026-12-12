// Note (M4, 20261029100300): the backup table is dropped on prod later; this spec re-creates it inside its throwaway database from the migration's own CREATE TABLE, so it needs no change.
// PR 0 — stacked SA payroll cell overrides: keep the newest edit per cell, back
// up the rest, then a UNIQUE index so a cell can never stack again. Proves:
//   (1) pre-fix the table accepts a second row on the same cell;
//   (2) post-fix the newest edit (edited_at, then id) survives in every stacked
//       cell, untouched cells are untouched, the backup holds exactly the
//       removed rows and is unreachable to signed-in sessions, and the index
//       refuses a re-stack;
//   (3) from zero (CI replay — no stacked cells) the block no-ops and the index
//       still lands; an implausibly large stack refuses instead of deleting.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const DMC = 501, DMC2 = 502, ED = 1

const fixture = `
CREATE TABLE public.sa_payroll_cell_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), payroll_dmc_id uuid NOT NULL, cell_date date NOT NULL,
  cell_hour_start time NOT NULL, cell_hour_end time NOT NULL, original_value text, override_value text NOT NULL,
  reason text NOT NULL, edited_by uuid NOT NULL, edited_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX idx_sa_payroll_override_dmc ON public.sa_payroll_cell_overrides (payroll_dmc_id, cell_date, cell_hour_start);
ALTER TABLE public.sa_payroll_cell_overrides ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sa_payroll_cell_overrides TO authenticated;
GRANT ALL ON public.sa_payroll_cell_overrides TO service_role;
`
const row = (n, dmc, date, hour, value, at) =>
  `('${id(n)}', '${id(dmc)}', '${date}', '${hour}', '${hour.replace(/^(\d\d)/, (h) => String(+h + 1).padStart(2, '0'))}', NULL, '${value}', 'r', '${id(ED)}', '${at}')`
const ins = (...rows) =>
  `INSERT INTO public.sa_payroll_cell_overrides (id, payroll_dmc_id, cell_date, cell_hour_start, cell_hour_end, original_value, override_value, reason, edited_by, edited_at) VALUES ${rows.join(', ')};`

// Cell X: three edits, the newest (by edited_at) is the middle id. Cell Y: two
// edits with the SAME edited_at — id breaks the tie. Cell Z: a single row.
const stacked = ins(
  row(11, DMC, '2026-05-02', '08:00', 'OLD', '2026-05-02T01:00:00Z'),
  row(12, DMC, '2026-05-02', '08:00', 'NEWEST', '2026-05-02T03:00:00Z'),
  row(13, DMC, '2026-05-02', '08:00', 'MIDDLE', '2026-05-02T02:00:00Z'),
  row(21, DMC, '2026-05-03', '09:00', 'TIE-LOW', '2026-05-03T01:00:00Z'),
  row(22, DMC, '2026-05-03', '09:00', 'TIE-HIGH', '2026-05-03T01:00:00Z'),
  row(31, DMC2, '2026-05-02', '08:00', 'ALONE', '2026-05-02T01:00:00Z'),
)
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const value = (dmc, date, hour) =>
  `(SELECT string_agg(override_value, ',') FROM public.sa_payroll_cell_overrides WHERE payroll_dmc_id = '${id(dmc)}' AND cell_date = '${date}' AND cell_hour_start = '${hour}')`
const restack = ins(row(99, DMC, '2026-05-02', '08:00', 'AGAIN', '2026-05-04T00:00:00Z'))
const asAuthed = `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"role":"authenticated"}', false);`

export default {
  fixture,
  payloadFrom: {
    file: 'supabase/migrations/20261002090100_sa_payroll_override_dedupe_unique.sql',
    from: 'CREATE TABLE IF NOT EXISTS public.sa_payroll_cell_overrides_dedupe_backup_20261002',
    to: 'DROP INDEX IF EXISTS public.idx_sa_payroll_override_dmc;',
  },
  arms: [
    { name: 'pre-fix: a cell accepts a second row', payload: 'SELECT 1;', setup: stacked, check: restack, expect: 'pass' },

    { name: 'newest edit survives in every stacked cell; single cells untouched', setup: stacked,
      check: [
        assert(`${value(DMC, '2026-05-02', '08:00')} = 'NEWEST'`, 'cell X kept the wrong row'),
        assert(`${value(DMC, '2026-05-03', '09:00')} = 'TIE-HIGH'`, 'cell Y tie not broken by id desc'),
        assert(`${value(DMC2, '2026-05-02', '08:00')} = 'ALONE'`, 'single cell changed'),
        assert(`(SELECT count(*) FROM public.sa_payroll_cell_overrides) = 3`, 'wrong surviving row count'),
      ].join('\n'), expect: 'pass' },
    { name: 'backup holds exactly the removed rows', setup: stacked,
      check: assert(`(SELECT array_agg(override_value ORDER BY override_value) FROM public.sa_payroll_cell_overrides_dedupe_backup_20261002) = ARRAY['MIDDLE','OLD','TIE-LOW']`,
        'backup does not match the removed rows'), expect: 'pass' },
    { name: 'unique index refuses a re-stack', setup: stacked, check: restack,
      expectError: 'duplicate key value violates unique constraint "sa_payroll_cell_overrides_cell_key"' },
    { name: 'the old non-unique index is gone', setup: stacked,
      check: assert(`to_regclass('public.idx_sa_payroll_override_dmc') IS NULL`, 'old index still there'), expect: 'pass' },
    { name: 'signed-in sessions cannot read the backup', setup: stacked,
      check: asAuthed + 'SELECT 1 FROM public.sa_payroll_cell_overrides_dedupe_backup_20261002;',
      expectError: 'permission denied for table sa_payroll_cell_overrides_dedupe_backup_20261002' },
    { name: 'from zero: no stacked cells → no-op, index still lands',
      check: assert(`to_regclass('public.sa_payroll_cell_overrides_cell_key') IS NOT NULL`, 'index missing') +
        assert(`(SELECT count(*) FROM public.sa_payroll_cell_overrides_dedupe_backup_20261002) = 0`, 'backup not empty'),
      expect: 'pass' },
    { name: 'an implausibly large stack refuses instead of deleting',
      setup: `INSERT INTO public.sa_payroll_cell_overrides (payroll_dmc_id, cell_date, cell_hour_start, cell_hour_end, override_value, reason, edited_by)
        SELECT '${id(DMC)}', '2026-05-02', '08:00', '09:00', 'X' || g, 'r', '${id(ED)}' FROM generate_series(1, 1002) g;`,
      expectError: 'far above the 155 measured' },
  ],
}
