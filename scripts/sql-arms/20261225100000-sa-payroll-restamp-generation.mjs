// scripts/sql-arms/20261225100000-sa-payroll-restamp-generation.mjs
// SA payroll restamp (#2342, migration 20261225100000): the SUBMISSION-GENERATION token.
// Proves, with separately COMMITTED transactions (inside one pgTAP transaction now() is fixed, so gen1 = gen2 there and the
// case cannot be shown): Submit (fingerprint A) -> withdraw (submitted_at NULL, totals 0) -> Submit again with the SAME fingerprint A
// writes a NEW submitted_at, and a delayed restamp that still holds the FIRST generation is refused as 'superseded' without touching
// the second submission's totals. The same fingerprint on both submissions is the point: a fingerprint-only compare-and-set could not
// tell them apart.
// CONTROL: the migration's submitted_at compare removed -> the stale restamp overwrites the later submission -> the arm goes red.
// NOT proved here: grants, argument validation and the CAS refusals (supabase/tests/sa_payroll_restamp_submit.test.sql).
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { slice, inFn as inFnOf, id, asService, assert } from './lib/kit.mjs'

const MIG_SUBMIT = 'supabase/migrations/20261107110000_sa_submit_date_backstop.sql'
const MIG = 'supabase/migrations/20261225100000_sa_payroll_restamp_submit.sql'
// kit.slice reads the files at import time (the cache trace needs the shared helper's read to run); both slices end at the last statement of their file.
const submitFn = slice(MIG_SUBMIT, 'CREATE OR REPLACE FUNCTION public.submit_sa_payroll_dmc(', 'GRANT EXECUTE ON FUNCTION public.submit_sa_payroll_dmc(')
const migration = slice(MIG, 'CREATE OR REPLACE FUNCTION public.submit_sa_payroll_dmc_tracked(', "NOTIFY pgrst, 'reload schema';")
const payload = `${submitFn}\n${migration}`

const COMPARE = 'IF v_row.submitted_at <> p_expected_submitted_at THEN'
const noGenerationCompare = inFnOf(payload, 'restamp_sa_payroll_submit', COMPARE, 'IF false THEN', 'noGenerationCompare')
if (noGenerationCompare === payload) throw new Error('control: noGenerationCompare did not change the payload')

const SA = 1
const ACTOR = 2
const PERIOD = 3
const DMC = 4
const FP_A = 'a'.repeat(64)

const fixture = `
ALTER ROLE service_role BYPASSRLS;
-- Mimic Supabase: functions created in public are born executable by every API role.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[]);
CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY, start_date date NOT NULL, end_date date NOT NULL);
CREATE TABLE public.sa_payroll_dmcs (
  id uuid PRIMARY KEY,
  sa_id uuid NOT NULL,
  payroll_period_id uuid NOT NULL REFERENCES public.payroll_periods(id),
  review_status text NOT NULL DEFAULT 'pending',
  submitted_at timestamptz,
  submitted_by uuid,
  total_mcdo_hours numeric NOT NULL DEFAULT 0,
  total_operation_hours numeric NOT NULL DEFAULT 0,
  total_admin_hours numeric NOT NULL DEFAULT 0,
  source_fingerprint text,
  fingerprint_version integer,
  approved_fingerprint text
);
CREATE TABLE public.gens (name text PRIMARY KEY, at timestamptz, outcome text);
GRANT ALL ON public.employees, public.payroll_periods, public.sa_payroll_dmcs, public.gens TO service_role;
INSERT INTO public.employees VALUES ('${id(SA)}', NULL, NULL);
INSERT INTO public.payroll_periods VALUES ('${id(PERIOD)}', '2026-05-01', '2026-05-15');
INSERT INTO public.sa_payroll_dmcs (id, sa_id, payroll_period_id) VALUES ('${id(DMC)}', '${id(SA)}', '${id(PERIOD)}');
`

const submit = (mcdo) => `public.submit_sa_payroll_dmc_tracked('${id(DMC)}', '${id(ACTOR)}', ${mcdo}, 2, 3, '${FP_A}', 1)`
const restamp = (gen) => `public.restamp_sa_payroll_submit('${id(DMC)}', ${gen}, '${FP_A}', 9, 9, 9, '${'b'.repeat(64)}', 1)`
const tx = (sql) => `BEGIN; ${asService} ${sql} COMMIT; RESET ROLE; SELECT pg_sleep(0.05);`
const col = (c) => `(SELECT ${c} FROM public.sa_payroll_dmcs WHERE id = '${id(DMC)}')`

const sequence = `
${tx(`INSERT INTO public.gens SELECT 'gen1', (${submit(1)}->>'submitted_at')::timestamptz, NULL;`)}
${tx(`UPDATE public.sa_payroll_dmcs SET submitted_at = NULL, submitted_by = NULL, total_mcdo_hours = 0, total_operation_hours = 0, total_admin_hours = 0 WHERE id = '${id(DMC)}';`)}
${tx(`INSERT INTO public.gens SELECT 'gen2', (${submit(4)}->>'submitted_at')::timestamptz, NULL;`)}
${assert(`(SELECT at FROM public.gens WHERE name = 'gen1') IS NOT NULL AND (SELECT at FROM public.gens WHERE name = 'gen2') = ${col('submitted_at')}`, 'generation: the token must be the stored submitted_at of the second submission')}
${assert(`(SELECT at FROM public.gens WHERE name = 'gen2') <> (SELECT at FROM public.gens WHERE name = 'gen1')`, 'generation: a resubmission must write a new submitted_at')}
${tx(`INSERT INTO public.gens SELECT 'stale', NULL, ${restamp(`(SELECT at FROM public.gens WHERE name = 'gen1')`)};`)}
`

export default {
  fixture,
  payload,
  arms: [
    {
      name: 'same fingerprint on resubmission: a restamp holding the FIRST generation is superseded and the second submission keeps its totals',
      check: `${sequence}
        ${assert(`(SELECT outcome FROM public.gens WHERE name = 'stale') = 'superseded'`, 'a stale restamp must be refused as superseded')}
        ${assert(`${col('total_mcdo_hours')} = 4 AND ${col('source_fingerprint')} = '${FP_A}'`, 'a stale restamp overwrote the later submission')}
        ${tx(`INSERT INTO public.gens SELECT 'fresh', NULL, ${restamp(`(SELECT at FROM public.gens WHERE name = 'gen2')`)};`)}
        ${assert(`(SELECT outcome FROM public.gens WHERE name = 'fresh') = 'restamped' AND ${col('total_mcdo_hours')} = 9 AND ${col('source_fingerprint')} = '${'b'.repeat(64)}'`, 'the matching generation must be restamped')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL: the submitted_at compare removed -> the stale restamp overwrites the later submission',
      payload: noGenerationCompare,
      check: `${sequence}
        ${assert(`${col('total_mcdo_hours')} = 4`, 'a stale restamp overwrote the later submission')}`,
      expectError: 'a stale restamp overwrote the later submission',
    },
  ],
}
