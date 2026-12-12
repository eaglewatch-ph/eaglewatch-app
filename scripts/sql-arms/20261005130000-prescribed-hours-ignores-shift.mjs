// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for 20261005130000 — prescribed_hours_for_shift ignores idof_entries.shift.
// Twin of the 20260918140000 fix to idof_authorized_permanent.
import fs from 'node:fs'

const payload = fs.readFileSync(
  'supabase/migrations/20261005130000_prescribed_hours_ignores_shift_label.sql', 'utf8')

const D = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']

// Fixture = the PRE-migration world: the minimal slice of idof_entries the
// function reads, and the LIVE prod function body, proconfig and ACL (prod
// 2026-10-05: {postgres=X, authenticated=X, service_role=X}).
const cols = (fam) => DAYS.map((d) => `${d}_${fam}_count int`).join(', ')
const fixture = `
CREATE TABLE public.idof_entries (
  id serial PRIMARY KEY, detachment_id uuid NOT NULL, request_type text NOT NULL,
  post_type text NOT NULL, start_date date, end_date date, hours_per_day numeric,
  shift text, ${cols('ds')}, ${cols('ns')}
);
GRANT SELECT ON public.idof_entries TO authenticated, service_role;
CREATE FUNCTION public.prescribed_hours_for_shift(p_detachment_id uuid, p_work_date date, p_shift text)
 RETURNS numeric LANGUAGE sql STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT e.hours_per_day
  FROM public.idof_entries e
  WHERE e.detachment_id = p_detachment_id
    AND e.request_type = 'increase'
    AND e.post_type = 'permanent'
    AND (e.start_date IS NULL OR e.start_date <= p_work_date)
    AND (e.end_date   IS NULL OR e.end_date   >= p_work_date)
    AND (
      p_shift IS NULL
      OR (p_shift = 'DS' AND e.shift = 'day')
      OR (p_shift = 'NS' AND e.shift = 'night')
    )
  ORDER BY e.start_date DESC NULLS LAST
  LIMIT 1;
$function$;
REVOKE EXECUTE ON FUNCTION public.prescribed_hours_for_shift(uuid, date, text) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.prescribed_hours_for_shift(uuid, date, text) TO authenticated, service_role;
`

// One IDOF row. ds/ns = a per-weekday count applied to all 7 days (0/null = none).
const row = ({ det, shift, hours, ds = 0, ns = 0, type = 'increase', post = 'permanent',
  start = '2026-01-01', end = null }) => {
  const dsv = DAYS.map(() => (ds === null ? 'NULL' : ds)).join(', ')
  const nsv = DAYS.map(() => (ns === null ? 'NULL' : ns)).join(', ')
  return `INSERT INTO public.idof_entries (detachment_id, request_type, post_type, start_date, end_date,
    hours_per_day, shift, ${DAYS.map((d) => `${d}_ds_count`).join(', ')}, ${DAYS.map((d) => `${d}_ns_count`).join(', ')})
    VALUES ('${D(det)}', '${type}', '${post}', ${start ? `'${start}'` : 'NULL'}, ${end ? `'${end}'` : 'NULL'},
    ${hours}, '${shift}', ${dsv}, ${nsv});`
}

const W = "'2026-09-27'"
// Assert prescribed_hours_for_shift(det, date, shift) IS NOT DISTINCT FROM expected.
const expectHours = (det, shift, expected, date = W) => `
DO $t$ DECLARE v numeric; BEGIN
  v := public.prescribed_hours_for_shift('${D(det)}', ${date}, ${shift === null ? 'NULL' : `'${shift}'`});
  IF v IS DISTINCT FROM ${expected === null ? 'NULL::numeric' : expected} THEN
    RAISE EXCEPTION 'det ${det} shift ${shift}: expected ${expected}, got %', v;
  END IF;
END $t$;`

// The McDo Shell NLEX T4 shape: ONE dual-shift row the IDOF form stamped 'day'.
const dual = row({ det: 1, shift: 'day', hours: 12, ds: 3, ns: 2 })
const dsOnly = row({ det: 2, shift: 'day', hours: 8, ds: 4 })
const nsOnlyNight = row({ det: 3, shift: 'night', hours: 11, ns: 5 })
// McDo SJDM Mulawin shape: night counts only, labelled 'day'.
const nsOnlyDay = row({ det: 4, shift: 'day', hours: 10, ns: 7 })
const dsLabelledNight = row({ det: 5, shift: 'night', hours: 9, ds: 2 })
const nullCounts = row({ det: 6, shift: 'day', hours: 12, ds: null, ns: 4 })
const world = [dual, dsOnly, nsOnlyNight, nsOnlyDay, dsLabelledNight, nullCounts].join('\n')

const check = world + expectHours(1, 'NS', 12) + expectHours(1, 'DS', 12)

export default { fixture, payload, check, arms: [
  { name: 'dual-shift row stamped day returns its hours for NS (the bug) and DS', expect: 'pass' },
  { name: 'PRE-FIX reproduces the bug: without the migration NS on a dual row is NULL',
    payload: '', expectError: 'det 1 shift NS: expected 12, got <NULL>' },

  { name: 'DS-only row: DS hits, NS misses',
    check: world + expectHours(2, 'DS', 8) + expectHours(2, 'NS', null), expect: 'pass' },
  { name: 'NS-only row labelled night: NS hits, DS misses (the label no longer rescues it, counts do)',
    check: world + expectHours(3, 'NS', 11) + expectHours(3, 'DS', null), expect: 'pass' },
  { name: 'NS-only row labelled day: NS hits, DS misses',
    check: world + expectHours(4, 'NS', 10) + expectHours(4, 'DS', null), expect: 'pass' },
  { name: 'DS counts on a row labelled night: DS hits, NS misses (label ignored in both directions)',
    check: world + expectHours(5, 'DS', 9) + expectHours(5, 'NS', null), expect: 'pass' },
  { name: 'NULL count columns are treated as zero, not as unknown',
    check: world + expectHours(6, 'NS', 12) + expectHours(6, 'DS', null), expect: 'pass' },
  { name: 'p_shift NULL still matches every row',
    check: world + expectHours(2, null, 8) + expectHours(3, null, 11) + expectHours(1, null, 12), expect: 'pass' },
  { name: 'unrecognised shift code matches nothing',
    check: world + expectHours(1, 'XX', null), expect: 'pass' },

  { name: 'a decrease row and a non-permanent row are never read',
    check: row({ det: 7, shift: 'day', hours: 12, ns: 2, type: 'decrease' })
         + row({ det: 8, shift: 'day', hours: 12, ns: 2, post: 'temporary' })
         + expectHours(7, 'NS', null) + expectHours(8, 'NS', null), expect: 'pass' },
  { name: 'date window: before start and after end miss, inside hits',
    check: row({ det: 9, shift: 'day', hours: 12, ns: 2, start: '2026-09-01', end: '2026-09-30' })
         + expectHours(9, 'NS', 12) + expectHours(9, 'NS', null, "'2026-08-31'")
         + expectHours(9, 'NS', null, "'2026-10-01'"), expect: 'pass' },
  { name: 'ORDER BY start_date DESC: the later covering row wins, NULL start_date last',
    check: row({ det: 10, shift: 'day', hours: 8, ns: 1, start: null })
         + row({ det: 10, shift: 'day', hours: 9, ns: 1, start: '2026-01-01' })
         + row({ det: 10, shift: 'day', hours: 12, ns: 1, start: '2026-06-01' })
         + expectHours(10, 'NS', 12), expect: 'pass' },

  // ── Everything else the migration must preserve ────────────────────────
  { name: 'proconfig search_path is restated, not dropped',
    check: `DO $t$ BEGIN
      IF (SELECT proconfig FROM pg_proc WHERE oid = 'public.prescribed_hours_for_shift(uuid,date,text)'::regprocedure)
         IS DISTINCT FROM ARRAY['search_path=public, extensions, pg_temp'] THEN
        RAISE EXCEPTION 'proconfig is %', (SELECT proconfig FROM pg_proc WHERE oid = 'public.prescribed_hours_for_shift(uuid,date,text)'::regprocedure);
      END IF; END $t$;`, expect: 'pass' },
  { name: 'volatility and security mode unchanged (STABLE, INVOKER)',
    check: `DO $t$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.prescribed_hours_for_shift(uuid,date,text)'::regprocedure
                      AND provolatile = 's' AND NOT prosecdef) THEN RAISE EXCEPTION 'volatility/secdef changed'; END IF;
    END $t$;`, expect: 'pass' },
  { name: 'ACL is exactly postgres + authenticated + service_role; PUBLIC and anon closed',
    check: `DO $t$ DECLARE acl text; BEGIN
      SELECT proacl::text INTO acl FROM pg_proc WHERE oid = 'public.prescribed_hours_for_shift(uuid,date,text)'::regprocedure;
      IF acl IS DISTINCT FROM '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}' THEN
        RAISE EXCEPTION 'acl is %', acl; END IF;
      IF has_function_privilege('anon', 'public.prescribed_hours_for_shift(uuid,date,text)', 'EXECUTE') THEN
        RAISE EXCEPTION 'anon can execute'; END IF;
    END $t$;`, expect: 'pass' },
  { name: 'authenticated can still call it (nested INVOKER callers need this)',
    check: world + `SET ROLE authenticated;` + expectHours(1, 'NS', 12) + `RESET ROLE;`, expect: 'pass' },
  { name: 'anon cannot call it',
    check: `SET ROLE anon; SELECT public.prescribed_hours_for_shift('${D(1)}', ${W}, 'NS');`,
    expectError: 'permission denied for function prescribed_hours_for_shift' },
  { name: 'idempotent: running the migration twice is harmless',
    payload: payload + '\n' + payload, expect: 'pass' },
] }
