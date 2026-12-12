// Proofs for 20260924150000_authorized_guards_effective.sql.
//
// The fixture is the PRE-migration world, built from the LIVE prod definitions
// read on 2026-09-24 (pg_get_functiondef): authorized_guards_on_date
// (permanent lines only, legacy per-day totals, unfloored) and
// recompute_dtr_flags (flags only when authorized > 0), plus the columns they
// read. The `pre-fix:` arms run WITHOUT the payload and must reproduce each bug,
// which is what makes the post-fix arms meaningful. Every behaviour arm asserts
// the FLAGS recompute_dtr_flags writes, not just the helper's return value.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'

const MIG = 'supabase/migrations/20260924150000_authorized_guards_effective.sql'
const payload = fs.readFileSync(MIG, 'utf8')
// The migration's own postcondition, re-run after an `inject` sabotage.
const VERIFY = payload.slice(payload.indexOf('DO $verify$'))

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
// 2026-09-21 is a Monday → mon_* columns.
const DAY = '2026-09-21'
// Sites (all Monday counts):
//  AUG    perm DS 2                     + temp DS +1            → effective 3
//  RED    perm DS 3                     + temp DS −1            → 2
//  ZERO   perm DS 2                     + temp DS −2            → 0 (explicit zero)
//  CROSS  perm DS 2 + NS 2 (two rows)   + temp DS −3            → 2 (per-shift clamp; a
//                                                                   cross-shift clamp gives 1)
//  NOIDOF no IDOF at all                                        → NULL (never judged)
//  TEMPONLY no permanent, temp DS +2                            → 2 (judged against the augmentation)
//  PLAIN  perm DS 4                                             → 4
const AUG = id(201), RED = id(202), ZERO = id(203), CROSS = id(204), NOIDOF = id(205), TEMPONLY = id(206), PLAIN = id(207)

const line = (site, post, req, ds, ns = 0, total = ds + ns) =>
  `('${site}', '${post}', '${req}', '2026-01-01', NULL, ${total}, ${ds}, ${ns})`

const fixture = `
CREATE TABLE idof_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid, post_type text, request_type text, start_date date, end_date date,
  sun_count int DEFAULT 0, mon_count int DEFAULT 0, tue_count int DEFAULT 0, wed_count int DEFAULT 0,
  thu_count int DEFAULT 0, fri_count int DEFAULT 0, sat_count int DEFAULT 0,
  sun_ds_count int DEFAULT 0, mon_ds_count int DEFAULT 0, tue_ds_count int DEFAULT 0, wed_ds_count int DEFAULT 0,
  thu_ds_count int DEFAULT 0, fri_ds_count int DEFAULT 0, sat_ds_count int DEFAULT 0,
  sun_ns_count int DEFAULT 0, mon_ns_count int DEFAULT 0, tue_ns_count int DEFAULT 0, wed_ns_count int DEFAULT 0,
  thu_ns_count int DEFAULT 0, fri_ns_count int DEFAULT 0, sat_ns_count int DEFAULT 0);
INSERT INTO idof_entries (detachment_id, post_type, request_type, start_date, end_date, mon_count, mon_ds_count, mon_ns_count) VALUES
 ${line(AUG, 'permanent', 'increase', 2)},
 ${line(AUG, 'temporary', 'increase', 1)},
 ${line(RED, 'permanent', 'increase', 3)},
 ${line(RED, 'temporary', 'decrease', 1)},
 ${line(ZERO, 'permanent', 'increase', 2)},
 ${line(ZERO, 'temporary', 'decrease', 2)},
 ${line(CROSS, 'permanent', 'increase', 2, 0)},
 ${line(CROSS, 'permanent', 'increase', 0, 2)},
 ${line(CROSS, 'temporary', 'decrease', 3, 0)},
 ${line(TEMPONLY, 'temporary', 'increase', 2)},
 ${line(PLAIN, 'permanent', 'increase', 4)};

CREATE TABLE dtr_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid, work_date date, status text,
  time_in timestamptz, time_out timestamptz,
  hours_rendered numeric, hours_worked numeric,
  is_extension boolean DEFAULT false, is_undertime boolean DEFAULT false,
  flag_type text);

-- LIVE prod definitions (2026-09-24) + their live ACLs.
CREATE FUNCTION public.authorized_guards_on_date(p_detachment_id uuid, p_work_date date)
 RETURNS integer LANGUAGE sql STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT COALESCE(SUM(
    (CASE WHEN e.request_type='increase' THEN 1 ELSE -1 END) *
    (CASE EXTRACT(DOW FROM p_work_date)::int
       WHEN 0 THEN e.sun_count WHEN 1 THEN e.mon_count WHEN 2 THEN e.tue_count
       WHEN 3 THEN e.wed_count WHEN 4 THEN e.thu_count WHEN 5 THEN e.fri_count
       WHEN 6 THEN e.sat_count END)
  ), 0)::int
  FROM public.idof_entries e
  WHERE e.detachment_id = p_detachment_id
    AND e.post_type = 'permanent'
    AND (e.start_date IS NULL OR e.start_date <= p_work_date)
    AND (e.end_date   IS NULL OR e.end_date   >= p_work_date);
$function$;
REVOKE EXECUTE ON FUNCTION public.authorized_guards_on_date(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.authorized_guards_on_date(uuid, date) TO authenticated, service_role;

CREATE FUNCTION public.recompute_dtr_flags(p_detachment_id uuid, p_work_date date)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
DECLARE
  v_authorized int;
  v_present_count int;
  v_is_duplicate boolean;
BEGIN
  IF p_detachment_id IS NULL OR p_work_date IS NULL THEN RETURN; END IF;
  v_authorized := public.authorized_guards_on_date(p_detachment_id, p_work_date);
  SELECT COUNT(*) INTO v_present_count FROM public.dtr_entries
   WHERE detachment_id = p_detachment_id AND work_date = p_work_date AND status = 'present';
  v_is_duplicate := v_authorized IS NOT NULL AND v_authorized > 0 AND v_present_count > v_authorized;
  UPDATE public.dtr_entries d
  SET flag_type = CASE
    WHEN v_is_duplicate AND d.status = 'present' THEN 'duplicate_soundoff'
    WHEN d.status = 'day_off' AND (d.time_in IS NOT NULL OR d.time_out IS NOT NULL) THEN 'day_off_conflict'
    WHEN d.status = 'present' AND d.time_in IS NOT NULL AND d.time_out IS NULL THEN 'missing_end'
    WHEN d.status = 'present' AND d.time_in IS NULL AND d.time_out IS NOT NULL THEN 'missing_start'
    WHEN d.status = 'present' AND d.hours_rendered IS NOT NULL AND d.hours_worked IS NOT NULL
         AND ABS(d.hours_rendered - d.hours_worked) > 0.5 AND d.is_extension = false AND d.is_undertime = false
      THEN 'mismatch'
    WHEN d.is_extension = true THEN 'extension'
    WHEN d.is_undertime = true THEN 'undertime'
    ELSE NULL
  END
  WHERE d.detachment_id = p_detachment_id AND d.work_date = p_work_date;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.recompute_dtr_flags(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.recompute_dtr_flags(uuid, date) TO service_role;
GRANT SELECT ON idof_entries TO authenticated;
`

/** n present guards (clean rows: both times, matching hours) at `site` on DAY,
 *  recompute as service_role, then assert how many were flagged duplicate. */
const flagged = (site, present, expected) => `
INSERT INTO dtr_entries (detachment_id, work_date, status, time_in, time_out, hours_rendered, hours_worked)
SELECT '${site}', '${DAY}', 'present', now(), now(), 12, 12 FROM generate_series(1, ${present});
SET ROLE service_role;
SELECT public.recompute_dtr_flags('${site}', '${DAY}');
RESET ROLE;
DO $t$ DECLARE v int; BEGIN
  SELECT count(*) INTO v FROM dtr_entries WHERE detachment_id = '${site}' AND flag_type = 'duplicate_soundoff';
  IF v <> ${expected} THEN RAISE EXCEPTION 'expected ${expected} flagged, got %', v; END IF;
END $t$;`

/** n clean present rows at `site` on `day`, flagged by the CURRENT (old, in
 *  a setup step) recompute_dtr_flags — i.e. stale stored flags. */
const staleFlags = (site, present, day = DAY) => `
INSERT INTO dtr_entries (detachment_id, work_date, status, time_in, time_out, hours_rendered, hours_worked)
SELECT '${site}', '${day}', 'present', now(), now(), 12, 12 FROM generate_series(1, ${present});
SELECT public.recompute_dtr_flags('${site}', '${day}');`

/** Assert how many rows at `site` are flagged duplicate (no recompute). */
const countFlagged = (site, expected) => `
DO $t$ DECLARE v int; BEGIN
  SELECT count(*) INTO v FROM dtr_entries WHERE detachment_id = '${site}' AND flag_type = 'duplicate_soundoff';
  IF v <> ${expected} THEN RAISE EXCEPTION 'expected ${expected} flagged, got %', v; END IF;
END $t$;`

/** Assert the helper's value, called as authenticated. */
const authIs = (site, n) => `SET ROLE authenticated;
DO $t$ DECLARE v int; BEGIN
  v := public.authorized_guards_on_date('${site}', '${DAY}');
  IF v IS DISTINCT FROM ${n} THEN RAISE EXCEPTION 'expected ${n}, got %', coalesce(v::text, 'NULL'); END IF;
END $t$;
RESET ROLE;`

export default {
  fixture,
  payload,
  arms: [
    // ── Faithfulness: each bug reproduces against the pre-fix world ──────────
    { name: 'pre-fix: 3 guards on a 2+1 augmented site are all flagged duplicate',
      payload: '', check: flagged(AUG, 3, 0), expectError: 'expected 0 flagged, got 3' },
    { name: 'pre-fix: 3 guards on a 3−1 reduced site are NOT flagged',
      payload: '', check: flagged(RED, 3, 3), expectError: 'expected 3 flagged, got 0' },
    { name: 'pre-fix: 1 guard on a site reduced to zero is NOT flagged',
      payload: '', check: flagged(ZERO, 1, 1), expectError: 'expected 1 flagged, got 0' },

    // ── Post-fix flags ───────────────────────────────────────────────────────
    { name: 'augmentation: 3 guards on 2+1 → none flagged', check: flagged(AUG, 3, 0), expect: 'pass' },
    { name: 'augmentation: 4 guards on 2+1 → all 4 flagged', check: flagged(AUG, 4, 4), expect: 'pass' },
    { name: 'reduction: 3 guards on 3−1 → flagged', check: flagged(RED, 3, 3), expect: 'pass' },
    { name: 'reduction: 2 guards on 3−1 → none flagged', check: flagged(RED, 2, 0), expect: 'pass' },
    { name: 'reduced to zero: 1 guard present → flagged', check: flagged(ZERO, 1, 1), expect: 'pass' },
    { name: 'per-shift clamp: DS reduction cannot cancel NS — 2 guards on (DS 2−3, NS 2) → none flagged',
      check: flagged(CROSS, 2, 0), expect: 'pass' },
    { name: 'no IDOF: 5 guards → never judged', check: flagged(NOIDOF, 5, 0), expect: 'pass' },
    { name: 'temporary-only (no permanent line): 5 guards on an approved +2 → flagged', check: flagged(TEMPONLY, 5, 5), expect: 'pass' },
    { name: 'temporary-only: 2 guards on an approved +2 → none flagged', check: flagged(TEMPONLY, 2, 0), expect: 'pass' },
    { name: 'permanent-only site unchanged: 5 guards on 4 → flagged', check: flagged(PLAIN, 5, 5), expect: 'pass' },

    // ── Stored-flag refresh: flags written by the OLD function before the
    //    migration are corrected by it, with no DTR write afterwards ───────────
    { name: 'refresh: 3 guards over-flagged on a 2+1 site before the migration are cleared by it',
      setup: staleFlags(AUG, 3), check: countFlagged(AUG, 0), expect: 'pass' },
    { name: 'refresh: 3 guards unflagged on a 3−1 site before the migration are flagged by it',
      setup: staleFlags(RED, 3), check: countFlagged(RED, 3), expect: 'pass' },
    { name: 'refresh CONTROL: without the payload the stale over-flags stay',
      payload: '', setup: staleFlags(AUG, 3), check: countFlagged(AUG, 0), expectError: 'expected 0 flagged, got 3' },
    { name: 'refresh: flags written against IDOF that has SINCE changed are corrected too (4 stale flags on a plain 4-post site)',
      setup: `INSERT INTO dtr_entries (detachment_id, work_date, status, time_in, time_out, hours_rendered, hours_worked, flag_type)
SELECT '${PLAIN}', '${DAY}', 'present', now(), now(), 12, 12, 'duplicate_soundoff' FROM generate_series(1, 4);`,
      check: countFlagged(PLAIN, 0), expect: 'pass' },
    { name: 'refresh leaves days before 2026-07-01 alone',
      setup: staleFlags(AUG, 3, '2026-06-01'), check: countFlagged(AUG, 3), expect: 'pass' },

    // ── Helper values ────────────────────────────────────────────────────────
    { name: 'helper: CROSS = 2 (per-shift), ZERO = 0, NOIDOF = NULL',
      check: authIs(CROSS, 2) + authIs(ZERO, 0) + authIs(NOIDOF, 'NULL'), expect: 'pass' },
    { name: 'REJECT anon calling the helper',
      check: `SET ROLE anon;\nSELECT public.authorized_guards_on_date('${AUG}', '${DAY}');`,
      expectError: 'permission denied for function authorized_guards_on_date' },
    { name: 'REJECT authenticated calling recompute_dtr_flags',
      check: `SET ROLE authenticated;\nSELECT public.recompute_dtr_flags('${AUG}', '${DAY}');`,
      expectError: 'permission denied for function recompute_dtr_flags' },

    // ── Postcondition controls: sabotage AFTER the payload, re-run its check ─
    { name: 'CONTROL postcondition catches the permanent-only helper coming back',
      inject: `CREATE OR REPLACE FUNCTION public.authorized_guards_on_date(p_detachment_id uuid, p_work_date date)
 RETURNS integer LANGUAGE sql STABLE SET search_path TO 'public', 'extensions', 'pg_temp'
AS $f$ SELECT COALESCE(SUM(e.mon_count), 0)::int FROM public.idof_entries e
  WHERE e.detachment_id = p_detachment_id AND e.post_type = 'permanent' $f$;`,
      check: VERIFY,
      expectError: 'does not net temporary lines' },
    { name: 'CONTROL postcondition catches the > 0 guard coming back in recompute_dtr_flags',
      inject: `CREATE OR REPLACE FUNCTION public.recompute_dtr_flags(p_detachment_id uuid, p_work_date date)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $f$ DECLARE v_authorized int; BEGIN
  v_authorized := public.authorized_guards_on_date(p_detachment_id, p_work_date);
  IF v_authorized IS NOT NULL AND v_authorized > 0 THEN NULL; END IF;
END $f$;`,
      check: VERIFY,
      expectError: 'still skips a zero requirement' },
    { name: 'CONTROL postcondition catches a dropped search_path pin',
      inject: `ALTER FUNCTION public.authorized_guards_on_date(uuid, date) RESET search_path;`,
      check: VERIFY,
      expectError: 'lost its search_path pin' },
    { name: 'CONTROL postcondition catches authenticated gaining EXECUTE on the flag function',
      inject: `GRANT EXECUTE ON FUNCTION public.recompute_dtr_flags(uuid, date) TO authenticated;`,
      check: VERIFY,
      expectError: 'authenticated can EXECUTE recompute_dtr_flags' },
  ],
}
