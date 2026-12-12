// scripts/sql-arms/20261229100100-master-sheet-backfill.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// The one-time cleanup at the end of 20261229100100_master_sheet_check.sql (plan A4 + C5): rows are SEEDED before the cleanup runs, then
// the cleanup (the migration's own text from its first WITH to the end) is applied and each shape is asserted.
//   height  "SG - LG" with two complete heights and SG >= LG splits; a half inch splits; free text and an SG range (5'4 - 5'6) stay, also in the compact half-inch shape (5'41/2 - 5'5).
//   education  exact SG / LG tokens are dropped; a value holding BOTH tokens stays; LGU is not LG; an empty result becomes NULL.
//   every changed value is logged first in master_sheet_backfill_log (originals restorable).
import { assert, slice } from './lib/kit.mjs'

// the cleanup is the migration's own text, from its first WITH to its last statement
const payload = slice('supabase/migrations/20261229100100_master_sheet_check.sql', 'WITH h AS (', 'WHERE d.id = e.id;')

const fixture = `
CREATE TABLE public.detachments (id uuid PRIMARY KEY, height_req text, education_req text, lady_guard_required boolean NOT NULL DEFAULT false, lg_height_req text);
CREATE TABLE public.master_sheet_backfill_log (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, detachment_id uuid NOT NULL, column_name text NOT NULL, old_value text, new_value text, at timestamptz NOT NULL DEFAULT now());
`
const D = (n) => `d9d90000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`
const seed = `INSERT INTO public.detachments (id, height_req, education_req) VALUES
  ('${D(1)}', '5''6 - 5''3', NULL),
  ('${D(2)}', '5''6 1/2 - 5''3', NULL),
  ('${D(3)}', '5-foot minimum', NULL),
  ('${D(4)}', '5''4 - 5''6', NULL),
  ('${D(5)}', NULL, 'SG, 3rd Yr'),
  ('${D(6)}', NULL, 'LGU grad, 4th Yr'),
  ('${D(7)}', NULL, '3rd Yr, SG'),
  ('${D(8)}', NULL, 'SG, 4th Yr, LG, HS'),
  ('${D(9)}', NULL, 'SG'),
  ('${D(10)}', '5''41/2 - 5''5', NULL);`
const h = (n) => `(SELECT height_req FROM public.detachments WHERE id = '${D(n)}')`
const lg = (n) => `(SELECT lg_height_req FROM public.detachments WHERE id = '${D(n)}')`
const flag = (n) => `(SELECT lady_guard_required FROM public.detachments WHERE id = '${D(n)}')`
const e = (n) => `(SELECT education_req FROM public.detachments WHERE id = '${D(n)}')`

export default {
  fixture,
  payload,
  arms: [
    {
      name: 'height: complete "SG - LG" pairs split (also with a half inch); free text and an SG range (also the compact 5\'41/2 shape) stay; the flag follows only the split ones',
      setup: seed,
      check: `${assert(`${h(1)} = '5''6' AND ${lg(1)} = '5''3' AND ${flag(1)}`, 'a complete SG - LG pair must split with the flag on')}
${assert(`${h(2)} = '5''6 1/2' AND ${lg(2)} = '5''3' AND ${flag(2)}`, 'a half-inch pair must split')}
${assert(`${h(3)} = '5-foot minimum' AND ${lg(3)} IS NULL AND NOT ${flag(3)}`, 'free text must stay untouched')}
${assert(`${h(4)} = '5''4 - 5''6' AND ${lg(4)} IS NULL AND NOT ${flag(4)}`, 'an SG range (first below second) must stay untouched')}
${assert(`${h(10)} = '5''41/2 - 5''5' AND ${lg(10)} IS NULL AND NOT ${flag(10)}`, 'a compact half-inch SG range (5 ft 4.5 in up to 5 ft 5 in) must stay untouched, not read as 41 inches')}`,
      expect: 'pass',
    },
    {
      name: 'education: SG / LG tokens are dropped, LGU is not LG, a value with BOTH tokens stays, an empty result is NULL',
      setup: seed,
      check: `${assert(`${e(5)} = '3rd Yr'`, 'SG, 3rd Yr must become 3rd Yr')}
${assert(`${e(6)} = 'LGU grad, 4th Yr'`, 'LGU grad is not an LG token')}
${assert(`${e(7)} = '3rd Yr'`, '3rd Yr, SG must become 3rd Yr')}
${assert(`${e(8)} = 'SG, 4th Yr, LG, HS'`, 'a value with both SG and LG must stay')}
${assert(`${e(9)} IS NULL`, 'SG alone must become NULL')}`,
      expect: 'pass',
    },
    {
      name: 'every changed value is logged with its original: 2 splits x 3 columns + 3 education = 9 rows, none for untouched rows',
      setup: seed,
      check: `${assert(`(SELECT count(*) FROM public.master_sheet_backfill_log) = 9`, 'expected 9 log rows')}
${assert(`(SELECT old_value FROM public.master_sheet_backfill_log WHERE detachment_id = '${D(1)}' AND column_name = 'height_req') = '5''6 - 5''3'`, 'the original height must be logged')}
${assert(`(SELECT old_value FROM public.master_sheet_backfill_log WHERE detachment_id = '${D(5)}' AND column_name = 'education_req') = 'SG, 3rd Yr'`, 'the original education must be logged')}
${assert(`NOT EXISTS (SELECT 1 FROM public.master_sheet_backfill_log WHERE detachment_id IN ('${D(3)}', '${D(4)}', '${D(6)}', '${D(8)}', '${D(10)}'))`, 'untouched rows must not be logged')}`,
      expect: 'pass',
    },
  ],
}
