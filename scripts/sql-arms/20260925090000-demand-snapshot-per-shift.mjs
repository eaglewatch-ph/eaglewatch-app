// Proofs for 20260925090000_demand_snapshot_per_shift.sql.
//
// The fixture is the PRE-migration world: its req_reg/augments CTEs are the
// LIVE prod compute_demand_snapshot verbatim (pg_get_functiondef, 2026-09-24
// — buckets IDOF lines by the legacy `shift` label crossed with the legacy
// per-day total columns) — the other CTEs (actual/mddbdo_streak/tags) are
// STUBBED to constants since no arm here exercises them, and the upsert's
// ON CONFLICT SET list is trimmed to the columns these arms actually check.
// Its live ACL (no PUBLIC/anon/authenticated EXECUTE, service_role only) and
// the minimal set of tables it reads/writes are faithful. The `pre-fix:` arm
// runs WITHOUT the payload and must reproduce the dual-shift bug, which is
// what makes the post-fix arms meaningful.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'

const MIG = 'supabase/migrations/20260925090000_demand_snapshot_per_shift.sql'
const payload = fs.readFileSync(MIG, 'utf8')
const VERIFY = payload.slice(payload.indexOf('DO $verify$'))

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const emp = (n) => `10000000-0000-0000-0000-${String(n).padStart(12, '0')}`

// 2026-09-21 is a Monday → mon_* columns. 2026-09-20 is the Sunday before it.
const DAY = '2026-09-21'
const SUN_DAY = '2026-09-20'

// Sites (all Monday counts unless noted):
//  DUAL    permanent, shift='day', mon_count=2, mon_ds_count=2, mon_ns_count=2
//          → legacy regular_ns=0 (shift='day' excludes it from the NS bucket);
//            canonical regular_ds=2, regular_ns=2 (dual-shift line, both read).
//  NIGHT   permanent, shift='night', legacy total mon_count=3 disagrees with
//          canonical mon_ns_count=5 → per-shift column wins post-fix.
//  PERMDEC permanent increase (ds4/ns4) + permanent decrease (ns1 only)
//          → regular_ds unaffected (4), regular_ns nets down (3).
//  TEMPINC permanent DS-only (ds2) + temporary NS-only line whose legacy
//          total (mon_count=2) disagrees with its canonical mon_ns_count=4;
//          6 employees on_duty → augment_ns_count, augment_count and
//          actual_reliever all change between legacy and canonical.
//  OUTWIN  permanent DS baseline (ds2) + a temporary DS line (ds5) whose
//          start/end window excludes DAY entirely → ignored.
//  SUNSITE permanent line with differing sun_ds_count (7) vs mon_ds_count (1)
//          → the weekday actually selects the column.
//  MERCK   Sunday, real prod shape (Merck 2026-09-24): permanent +3 DS/+2 NS,
//          -2 DS/-2 NS, and a dual-shift -1 DS/-1 NS → net DS 0, net NS -1 —
//          the per-shift floor takes regular_ns_count to 0, not -1.
//  DSCANCEL a DS-heavy decrease (net DS -2) alongside an NS increase (net NS
//          +2), same date → the DS floor must NOT let its surplus of
//          decreases cancel the NS requirement (regular_ds 0, regular_ns 2).
//  TEMPDEC permanent ds3/ns3 + a temporary DECREASE on NS only (ns2), 6 on
//          duty → augment_* stay SIGNED (augment_ns -2, augment_count -2, DS
//          untouched) and no floor reaches them; actual_reliever = 6-6-(-2) = 2.
const DUAL = id(301), NIGHT = id(302), PERMDEC = id(303), TEMPINC = id(304), OUTWIN = id(305), SUNSITE = id(306)
const MERCK = id(307), DSCANCEL = id(308), TEMPDEC = id(309)

const line = (site, post, req, opts) => {
  const o = {
    start: '2020-01-01', end: 'NULL', shift: 'day',
    total: 0, ds: 0, ns: 0, sunDs: null, sunNs: null,
    ...opts,
  }
  const endLit = o.end === 'NULL' ? 'NULL' : `'${o.end}'`
  const sunDs = o.sunDs ?? o.ds
  const sunNs = o.sunNs ?? o.ns
  return `('${site}', '${post}', '${req}', '${o.shift}', '${o.start}', ${endLit}, ${o.total}, ${o.ds}, ${o.ns}, ${sunDs}, ${sunNs})`
}

const fixture = `
CREATE TABLE detachments (
  id uuid PRIMARY KEY, reliever_ratio text DEFAULT '5:1', end_date date, status text DEFAULT 'operational',
  red_ds_mon int DEFAULT 0, red_ds_tue int DEFAULT 0, red_ds_wed int DEFAULT 0, red_ds_thu int DEFAULT 0,
  red_ds_fri int DEFAULT 0, red_ds_sat int DEFAULT 0, red_ds_sun int DEFAULT 0,
  red_ns_mon int DEFAULT 0, red_ns_tue int DEFAULT 0, red_ns_wed int DEFAULT 0, red_ns_thu int DEFAULT 0,
  red_ns_fri int DEFAULT 0, red_ns_sat int DEFAULT 0, red_ns_sun int DEFAULT 0);
INSERT INTO detachments (id) VALUES ('${DUAL}'), ('${NIGHT}'), ('${PERMDEC}'), ('${TEMPINC}'), ('${OUTWIN}'), ('${SUNSITE}'), ('${MERCK}'), ('${DSCANCEL}'), ('${TEMPDEC}');

CREATE TABLE idof_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid, post_type text, request_type text, shift text, start_date date, end_date date,
  mon_count int DEFAULT 0, sun_count int DEFAULT 0, tue_count int DEFAULT 0, wed_count int DEFAULT 0,
  thu_count int DEFAULT 0, fri_count int DEFAULT 0, sat_count int DEFAULT 0,
  mon_ds_count int DEFAULT 0, sun_ds_count int DEFAULT 0, tue_ds_count int DEFAULT 0, wed_ds_count int DEFAULT 0,
  thu_ds_count int DEFAULT 0, fri_ds_count int DEFAULT 0, sat_ds_count int DEFAULT 0,
  mon_ns_count int DEFAULT 0, sun_ns_count int DEFAULT 0, tue_ns_count int DEFAULT 0, wed_ns_count int DEFAULT 0,
  thu_ns_count int DEFAULT 0, fri_ns_count int DEFAULT 0, sat_ns_count int DEFAULT 0);
INSERT INTO idof_entries (detachment_id, post_type, request_type, shift, start_date, end_date, mon_count, mon_ds_count, mon_ns_count, sun_ds_count, sun_ns_count) VALUES
 ${line(DUAL, 'permanent', 'increase', { total: 2, ds: 2, ns: 2 })},
 ${line(NIGHT, 'permanent', 'increase', { shift: 'night', total: 3, ds: 0, ns: 5 })},
 ${line(PERMDEC, 'permanent', 'increase', { total: 8, ds: 4, ns: 4 })},
 ${line(PERMDEC, 'permanent', 'decrease', { total: 1, ds: 0, ns: 1 })},
 ${line(TEMPINC, 'permanent', 'increase', { total: 2, ds: 2, ns: 0 })},
 ${line(TEMPINC, 'temporary', 'increase', { shift: 'night', total: 2, ds: 0, ns: 4 })},
 ${line(OUTWIN, 'permanent', 'increase', { total: 2, ds: 2, ns: 0 })},
 ${line(OUTWIN, 'temporary', 'increase', { total: 5, ds: 5, ns: 0, start: '2020-01-01', end: '2020-12-31' })},
 ${line(SUNSITE, 'permanent', 'increase', { total: 1, ds: 1, ns: 0, sunDs: 7, sunNs: 0 })},
 ${line(MERCK, 'permanent', 'increase', { ds: 3, ns: 2, sunDs: 3, sunNs: 2 })},
 ${line(MERCK, 'permanent', 'decrease', { ds: 2, ns: 2, sunDs: 2, sunNs: 2 })},
 ${line(MERCK, 'permanent', 'decrease', { ds: 1, ns: 1, sunDs: 1, sunNs: 1 })},
 ${line(DSCANCEL, 'permanent', 'decrease', { ds: 2, ns: 0 })},
 ${line(DSCANCEL, 'permanent', 'increase', { ds: 0, ns: 2 })},
 ${line(TEMPDEC, 'permanent', 'increase', { total: 6, ds: 3, ns: 3 })},
 ${line(TEMPDEC, 'temporary', 'decrease', { shift: 'night', total: 2, ds: 0, ns: 2 })};

CREATE TABLE employees (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid, status text DEFAULT 'on_duty');
INSERT INTO employees (detachment_id, status)
SELECT '${TEMPINC}'::uuid, 'on_duty' FROM generate_series(1, 6)
UNION ALL SELECT '${TEMPDEC}'::uuid, 'on_duty' FROM generate_series(1, 6);

CREATE TABLE dtr_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid, guard_id uuid DEFAULT gen_random_uuid(), work_date date, status text);

CREATE TABLE non_conforming_tag_labels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), label text, active boolean DEFAULT true);
CREATE TABLE non_conforming_tags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid, label_id uuid, resolved_at timestamptz);

CREATE TABLE demand_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid NOT NULL, snapshot_date date NOT NULL,
  actual_gds int DEFAULT 0, augment_count int DEFAULT 0, excess_resign int DEFAULT 0,
  req_reg_gds int DEFAULT 0, req_reliever_4_1 numeric DEFAULT 0, req_reliever_6_1 numeric DEFAULT 0,
  gd_weekly_reduction int DEFAULT 0, actual_reliever int DEFAULT 0,
  actual_mddbdo numeric, top_streak_guard_id uuid, top_streak_days numeric,
  status_int int DEFAULT 0, status_ojt int DEFAULT 0, status_trg int DEFAULT 0, status_201 int DEFAULT 0,
  status_sus_rtb int DEFAULT 0, status_sl int DEFAULT 0, status_el int DEFAULT 0, status_vl int DEFAULT 0,
  remarks text, computed_at timestamptz DEFAULT now(),
  on_duty_count int DEFAULT 0, status_susp int DEFAULT 0, status_rtb int DEFAULT 0,
  regular_ds_count int DEFAULT 0, regular_ns_count int DEFAULT 0, augment_ds_count int DEFAULT 0, augment_ns_count int DEFAULT 0,
  required_relievers_count numeric, theoretical_mddbdo numeric,
  status_ptry_mtry int DEFAULT 0, status_awol int DEFAULT 0, status_other int DEFAULT 0,
  tag_pending_resignation int DEFAULT 0, tag_transfer_request int DEFAULT 0, tag_incomplete int DEFAULT 0,
  tag_expired_201_nbi int DEFAULT 0, tag_expired_201_police int DEFAULT 0, tag_expired_201_brgy int DEFAULT 0, tag_expired_201_combined int DEFAULT 0,
  UNIQUE (detachment_id, snapshot_date));

-- Live req_reg/augments CTEs verbatim (pg_get_functiondef, 2026-09-24); other
-- CTEs stubbed to constants (not exercised by any arm here) + its live ACL.
CREATE FUNCTION public.compute_demand_snapshot(p_date date)
 RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
DECLARE
  v_count int := 0;
  v_dow   int := EXTRACT(DOW FROM p_date)::int;
BEGIN
  WITH active_dets AS (
    SELECT DISTINCT d.id, d.reliever_ratio,
      NULLIF(split_part(COALESCE(d.reliever_ratio,''), ':', 1), '')::numeric AS k_ratio
    FROM public.detachments d
    WHERE (d.end_date IS NULL OR d.end_date >= p_date)
      AND d.status != 'terminated'
      AND (
        EXISTS (SELECT 1 FROM public.idof_entries i WHERE i.detachment_id = d.id)
        OR EXISTS (SELECT 1 FROM public.employees e WHERE e.detachment_id = d.id)
      )
  ),
  req_reg AS (
    SELECT d.id AS detachment_id,
      COALESCE(SUM(CASE WHEN e.shift = 'day' THEN
        (CASE WHEN e.request_type='increase' THEN 1 ELSE -1 END) *
        (CASE v_dow WHEN 0 THEN e.sun_count WHEN 1 THEN e.mon_count WHEN 2 THEN e.tue_count
           WHEN 3 THEN e.wed_count WHEN 4 THEN e.thu_count WHEN 5 THEN e.fri_count WHEN 6 THEN e.sat_count END)
        ELSE 0 END), 0)::int AS regular_ds_count,
      COALESCE(SUM(CASE WHEN e.shift = 'night' THEN
        (CASE WHEN e.request_type='increase' THEN 1 ELSE -1 END) *
        (CASE v_dow WHEN 0 THEN e.sun_count WHEN 1 THEN e.mon_count WHEN 2 THEN e.tue_count
           WHEN 3 THEN e.wed_count WHEN 4 THEN e.thu_count WHEN 5 THEN e.fri_count WHEN 6 THEN e.sat_count END)
        ELSE 0 END), 0)::int AS regular_ns_count
    FROM active_dets d
    LEFT JOIN public.idof_entries e ON e.detachment_id = d.id AND e.post_type = 'permanent'
     AND (e.start_date IS NULL OR e.start_date <= p_date) AND (e.end_date IS NULL OR e.end_date >= p_date)
    GROUP BY d.id
  ),
  augments AS (
    SELECT d.id AS detachment_id,
      COALESCE(SUM(CASE WHEN e.shift = 'day' THEN
        (CASE WHEN e.request_type='increase' THEN 1 ELSE -1 END) *
        (CASE v_dow WHEN 0 THEN e.sun_count WHEN 1 THEN e.mon_count WHEN 2 THEN e.tue_count
           WHEN 3 THEN e.wed_count WHEN 4 THEN e.thu_count WHEN 5 THEN e.fri_count WHEN 6 THEN e.sat_count END)
        ELSE 0 END), 0)::int AS augment_ds_count,
      COALESCE(SUM(CASE WHEN e.shift = 'night' THEN
        (CASE WHEN e.request_type='increase' THEN 1 ELSE -1 END) *
        (CASE v_dow WHEN 0 THEN e.sun_count WHEN 1 THEN e.mon_count WHEN 2 THEN e.tue_count
           WHEN 3 THEN e.wed_count WHEN 4 THEN e.thu_count WHEN 5 THEN e.fri_count WHEN 6 THEN e.sat_count END)
        ELSE 0 END), 0)::int AS augment_ns_count
    FROM active_dets d
    LEFT JOIN public.idof_entries e ON e.detachment_id = d.id AND e.post_type = 'temporary'
     AND (e.start_date IS NULL OR e.start_date <= p_date) AND (e.end_date IS NULL OR e.end_date >= p_date)
    GROUP BY d.id
  ),
  reductions AS (
    SELECT d.id AS detachment_id,
      COALESCE((SELECT CASE v_dow
          WHEN 0 THEN dx.red_ds_sun + dx.red_ns_sun WHEN 1 THEN dx.red_ds_mon + dx.red_ns_mon
          WHEN 2 THEN dx.red_ds_tue + dx.red_ns_tue WHEN 3 THEN dx.red_ds_wed + dx.red_ns_wed
          WHEN 4 THEN dx.red_ds_thu + dx.red_ns_thu WHEN 5 THEN dx.red_ds_fri + dx.red_ns_fri
          WHEN 6 THEN dx.red_ds_sat + dx.red_ns_sat END
        FROM public.detachments dx WHERE dx.id = d.id), 0) AS gd_weekly_reduction
    FROM active_dets d
  ),
  actual AS (
    SELECT d.id AS detachment_id,
      COALESCE(SUM(CASE WHEN e.status NOT IN ('resigned','awol_unverified','awol_confirmed','awol_notice_sent','awol_permanent','dismissed','deceased','backout') THEN 1 ELSE 0 END), 0)::int AS actual_gds,
      COALESCE(SUM(CASE WHEN e.status IN ('on_duty','borrowed') THEN 1 ELSE 0 END), 0)::int AS on_duty_count,
      0::int AS status_int, 0::int AS status_ojt, 0::int AS status_sl, 0::int AS status_el, 0::int AS status_vl,
      0::int AS status_201, 0::int AS status_trg, 0::int AS status_ptry_mtry, 0::int AS status_rtb,
      0::int AS status_susp, 0::int AS status_awol, 0::int AS status_other
    FROM active_dets d
    LEFT JOIN public.employees e ON e.detachment_id = d.id
    GROUP BY d.id
  ),
  mddbdo_streak AS (
    SELECT id AS detachment_id, NULL::numeric AS actual_mddbdo, NULL::uuid AS top_streak_guard_id, NULL::numeric AS top_streak_days
    FROM active_dets
  ),
  tags AS (
    SELECT d.id AS detachment_id, 0::int AS tag_pending_resignation, 0::int AS tag_transfer_request, 0::int AS tag_incomplete,
      0::int AS tag_expired_201_nbi, 0::int AS tag_expired_201_police, 0::int AS tag_expired_201_brgy, 0::int AS tag_expired_201_combined
    FROM active_dets d
  )
  INSERT INTO public.demand_snapshots (
    detachment_id, snapshot_date, actual_gds, augment_count, excess_resign, req_reg_gds, req_reliever_4_1, req_reliever_6_1,
    gd_weekly_reduction, actual_reliever, actual_mddbdo, top_streak_guard_id, top_streak_days,
    status_int, status_ojt, status_trg, status_201, status_sus_rtb, status_sl, status_el, status_vl,
    on_duty_count, status_susp, status_rtb, regular_ds_count, regular_ns_count, augment_ds_count, augment_ns_count,
    required_relievers_count, theoretical_mddbdo, status_ptry_mtry, status_awol, status_other,
    tag_pending_resignation, tag_transfer_request, tag_incomplete,
    tag_expired_201_nbi, tag_expired_201_police, tag_expired_201_brgy, tag_expired_201_combined, computed_at)
  SELECT
    d.id, p_date, COALESCE(a.actual_gds, 0),
    COALESCE(au.augment_ds_count, 0) + COALESCE(au.augment_ns_count, 0),
    COALESCE(a.actual_gds, 0) - (COALESCE(rr.regular_ds_count, 0) + COALESCE(rr.regular_ns_count, 0)),
    COALESCE(rr.regular_ds_count, 0) + COALESCE(rr.regular_ns_count, 0),
    (COALESCE(rr.regular_ds_count, 0) + COALESCE(rr.regular_ns_count, 0)) / 4.0,
    (COALESCE(rr.regular_ds_count, 0) + COALESCE(rr.regular_ns_count, 0)) / 6.0,
    COALESCE(rd.gd_weekly_reduction, 0),
    GREATEST(0, COALESCE(a.on_duty_count, 0) - (COALESCE(rr.regular_ds_count, 0) + COALESCE(rr.regular_ns_count, 0)) - (COALESCE(au.augment_ds_count, 0) + COALESCE(au.augment_ns_count, 0)))::int,
    ms.actual_mddbdo, ms.top_streak_guard_id, ms.top_streak_days,
    COALESCE(a.status_int, 0), COALESCE(a.status_ojt, 0), COALESCE(a.status_trg, 0), COALESCE(a.status_201, 0),
    COALESCE(a.status_susp, 0), COALESCE(a.status_sl, 0), COALESCE(a.status_el, 0), COALESCE(a.status_vl, 0),
    COALESCE(a.on_duty_count, 0), COALESCE(a.status_susp, 0), COALESCE(a.status_rtb, 0),
    COALESCE(rr.regular_ds_count, 0), COALESCE(rr.regular_ns_count, 0), COALESCE(au.augment_ds_count, 0), COALESCE(au.augment_ns_count, 0),
    CASE WHEN d.k_ratio IS NULL OR d.k_ratio = 0 THEN NULL ELSE (COALESCE(rr.regular_ds_count, 0) + COALESCE(rr.regular_ns_count, 0))::numeric / d.k_ratio END,
    NULL,
    COALESCE(a.status_ptry_mtry, 0), COALESCE(a.status_awol, 0), COALESCE(a.status_other, 0),
    COALESCE(t.tag_pending_resignation, 0), COALESCE(t.tag_transfer_request, 0), COALESCE(t.tag_incomplete, 0),
    COALESCE(t.tag_expired_201_nbi, 0), COALESCE(t.tag_expired_201_police, 0), COALESCE(t.tag_expired_201_brgy, 0), COALESCE(t.tag_expired_201_combined, 0),
    now()
  FROM active_dets d
  LEFT JOIN req_reg rr ON rr.detachment_id = d.id
  LEFT JOIN augments au ON au.detachment_id = d.id
  LEFT JOIN reductions rd ON rd.detachment_id = d.id
  LEFT JOIN actual a ON a.detachment_id = d.id
  LEFT JOIN mddbdo_streak ms ON ms.detachment_id = d.id
  LEFT JOIN tags t ON t.detachment_id = d.id
  ON CONFLICT (detachment_id, snapshot_date) DO UPDATE SET
    actual_gds = EXCLUDED.actual_gds, augment_count = EXCLUDED.augment_count, excess_resign = EXCLUDED.excess_resign,
    req_reg_gds = EXCLUDED.req_reg_gds, req_reliever_4_1 = EXCLUDED.req_reliever_4_1, req_reliever_6_1 = EXCLUDED.req_reliever_6_1,
    gd_weekly_reduction = EXCLUDED.gd_weekly_reduction, actual_reliever = EXCLUDED.actual_reliever,
    on_duty_count = EXCLUDED.on_duty_count, status_susp = EXCLUDED.status_susp, status_rtb = EXCLUDED.status_rtb,
    regular_ds_count = EXCLUDED.regular_ds_count, regular_ns_count = EXCLUDED.regular_ns_count,
    augment_ds_count = EXCLUDED.augment_ds_count, augment_ns_count = EXCLUDED.augment_ns_count,
    required_relievers_count = EXCLUDED.required_relievers_count, computed_at = now();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.compute_demand_snapshot(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.compute_demand_snapshot(date) TO service_role;
`

const compute = (date) => `SET ROLE service_role;\nSELECT public.compute_demand_snapshot('${date}');\nRESET ROLE;`

// The payload with the per-shift floor on regular_ds_count/regular_ns_count
// stripped back out — i.e. the canonical-columns swap WITHOUT the floor this
// migration adds. Its own postcondition is cut off (it would refuse the
// unfloored body); the postcondition controls below run VERIFY against it. split/join, not a regex: a JS regex replacement string
// treats '$'' as special and mangles the payload's 'DO $verify$' if you reach
// for String.replace here.
const BODY = payload.slice(0, payload.indexOf('DO $verify$'))
const stripFloor = (sql, col) => sql
  .split(`), 0))::int AS ${col}`).join(`), 0)::int AS ${col}`)
const noFloorPayload = stripFloor(stripFloor(BODY, 'regular_ds_count'), 'regular_ns_count')
  .split('GREATEST(0, COALESCE(SUM(').join('COALESCE(SUM(')
if (noFloorPayload === BODY) {
  throw new Error('noFloorPayload: the GREATEST(0, …) markers were not found — did the migration text change?')
}
// One column's floor removed, the other kept: GREATEST(0, … sits on the line
// just before each column's alias, so drop exactly the first (DS) or second (NS).
const dropNthFloor = (sql, n) => {
  const parts = sql.split('GREATEST(0, COALESCE(SUM(')
  if (parts.length !== 3) throw new Error(`dropNthFloor: expected 2 floor markers, found ${parts.length - 1}`)
  return n === 0
    ? parts[0] + 'COALESCE(SUM(' + parts[1] + 'GREATEST(0, COALESCE(SUM(' + parts[2]
    : parts[0] + 'GREATEST(0, COALESCE(SUM(' + parts[1] + 'COALESCE(SUM(' + parts[2]
}
const noDsFloorPayload = stripFloor(dropNthFloor(BODY, 0), 'regular_ds_count')
const noNsFloorPayload = stripFloor(dropNthFloor(BODY, 1), 'regular_ns_count')

/** Assert a set of demand_snapshots columns for one (site, date) row. */
const assertCols = (site, date, expected) => {
  const checks = Object.entries(expected)
    .map(([col, val]) => `IF v.${col} IS DISTINCT FROM ${val} THEN RAISE EXCEPTION 'expected ${col}=${val}, got %', v.${col}; END IF;`)
    .join('\n  ')
  return `
DO $t$ DECLARE v record; BEGIN
  SELECT * INTO v FROM demand_snapshots WHERE detachment_id = '${site}' AND snapshot_date = '${date}';
  IF NOT FOUND THEN RAISE EXCEPTION 'no snapshot row for % on %', '${site}', '${date}'; END IF;
  ${checks}
END $t$;`
}

const countRows = (site, date, expected) => `
DO $t$ DECLARE v int; BEGIN
  SELECT count(*) INTO v FROM demand_snapshots WHERE detachment_id = '${site}' AND snapshot_date = '${date}';
  IF v <> ${expected} THEN RAISE EXCEPTION 'expected ${expected} row(s), got %', v; END IF;
END $t$;`

export default {
  fixture,
  payload,
  arms: [
    // ── Faithfulness: the pre-fix world reproduces the dual-shift bug ────────
    { name: 'pre-fix: dual-shift line labelled day drops the NS half (legacy regular_ns_count = 0)',
      payload: '',
      check: compute(DAY) + assertCols(DUAL, DAY, { regular_ns_count: 2 }),
      expectError: 'expected regular_ns_count=2, got 0' },

    // ── Post-fix behaviour ────────────────────────────────────────────────────
    { name: 'dual-shift line: both shifts read from their own per-shift column',
      check: compute(DAY) + assertCols(DUAL, DAY, { regular_ds_count: 2, regular_ns_count: 2, req_reg_gds: 4 }),
      expect: 'pass' },
    { name: 'night-labelled line whose legacy total disagrees with its per-shift column: per-shift wins',
      check: compute(DAY) + assertCols(NIGHT, DAY, { regular_ds_count: 0, regular_ns_count: 5 }),
      expect: 'pass' },
    { name: 'permanent decrease line on NS only subtracts from NS, DS unaffected',
      check: compute(DAY) + assertCols(PERMDEC, DAY, { regular_ds_count: 4, regular_ns_count: 3 }),
      expect: 'pass' },
    { name: 'temporary increase NS line: augment_ns_count, augment_count and actual_reliever all use the canonical number',
      check: compute(DAY) + assertCols(TEMPINC, DAY, {
        regular_ds_count: 2, regular_ns_count: 0,
        augment_ds_count: 0, augment_ns_count: 4, augment_count: 4,
        actual_reliever: 0,
      }),
      expect: 'pass' },
    { name: 'CONTROL: the same temporary line under the legacy body gives the wrong augment_ns_count and actual_reliever',
      payload: '',
      check: compute(DAY) + assertCols(TEMPINC, DAY, { augment_ns_count: 4, actual_reliever: 0 }),
      expectError: 'expected augment_ns_count=4, got 2' },
    { name: 'temporary DECREASE on NS only: augment_* stay signed (NS -2, DS 0), regular_* untouched',
      check: compute(DAY) + assertCols(TEMPDEC, DAY, {
        regular_ds_count: 3, regular_ns_count: 3,
        augment_ds_count: 0, augment_ns_count: -2, augment_count: -2,
        actual_reliever: 2,
      }),
      expect: 'pass' },
    { name: 'temporary line outside its start/end window is ignored',
      check: compute(DAY) + assertCols(OUTWIN, DAY, { regular_ds_count: 2, augment_ds_count: 0, augment_count: 0 }),
      expect: 'pass' },
    { name: 'weekday selection: a Sunday date reads sun_ds_count, not mon_ds_count',
      check: compute(SUN_DAY) + assertCols(SUNSITE, SUN_DAY, { regular_ds_count: 7 }),
      expect: 'pass' },
    { name: 'weekday selection control: the same site on the Monday reads mon_ds_count',
      check: compute(DAY) + assertCols(SUNSITE, DAY, { regular_ds_count: 1 }),
      expect: 'pass' },
    { name: 'upsert: computing the same date twice updates the row, does not duplicate it',
      check: compute(DAY) + compute(DAY) + countRows(DUAL, DAY, 1),
      expect: 'pass' },

    // ── Per-shift floor on regular_ds_count/regular_ns_count ──────────────────
    { name: 'Merck-shaped Sunday site: net NS -1 is floored to 0, req_reg_gds equals the (also-0) DS count',
      check: compute(SUN_DAY) + assertCols(MERCK, SUN_DAY, { regular_ds_count: 0, regular_ns_count: 0, req_reg_gds: 0 }),
      expect: 'pass' },
    { name: 'CONTROL: the same Merck-shaped site WITHOUT the per-shift floor goes negative (regular_ns_count -1)',
      payload: noFloorPayload,
      check: compute(SUN_DAY) + assertCols(MERCK, SUN_DAY, { regular_ns_count: 0 }),
      expectError: 'expected regular_ns_count=0, got -1' },
    { name: 'a DS-heavy decrease cannot cancel an NS requirement (DS net -2 floored to 0, NS net +2 stands)',
      check: compute(DAY) + assertCols(DSCANCEL, DAY, { regular_ds_count: 0, regular_ns_count: 2, req_reg_gds: 2 }),
      expect: 'pass' },
    { name: 'CONTROL: the same DS-heavy-decrease site WITHOUT the per-shift floor lets DS cancel NS (req_reg_gds 0)',
      payload: noFloorPayload,
      check: compute(DAY) + assertCols(DSCANCEL, DAY, { req_reg_gds: 2 }),
      expectError: 'expected req_reg_gds=2, got 0' },

    // ── Grants ───────────────────────────────────────────────────────────────
    { name: 'REJECT anon calling compute_demand_snapshot',
      check: `SET ROLE anon;\nSELECT public.compute_demand_snapshot('${DAY}');`,
      expectError: 'permission denied for function compute_demand_snapshot' },
    { name: 'REJECT authenticated calling compute_demand_snapshot',
      check: `SET ROLE authenticated;\nSELECT public.compute_demand_snapshot('${DAY}');`,
      expectError: 'permission denied for function compute_demand_snapshot' },
    { name: 'service_role can call compute_demand_snapshot',
      check: compute(DAY) + countRows(DUAL, DAY, 1),
      expect: 'pass' },

    // ── Postcondition controls: sabotage AFTER the payload, re-run its check ─
    { name: 'CONTROL postcondition catches the legacy shift-label bucketing coming back',
      inject: `CREATE OR REPLACE FUNCTION public.compute_demand_snapshot(p_date date)
 RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $f$ BEGIN
  -- CASE WHEN e.shift = 'day' THEN e.mon_count ELSE 0 END
  RETURN 0;
END; $f$;`,
      check: VERIFY,
      expectError: 'does not read the canonical per-shift columns' },
    { name: 'CONTROL postcondition catches authenticated gaining EXECUTE',
      inject: `GRANT EXECUTE ON FUNCTION public.compute_demand_snapshot(date) TO authenticated;`,
      check: VERIFY,
      expectError: 'authenticated can EXECUTE compute_demand_snapshot' },
    // The REAL migration body with a floor removed (not a stub): the two
    // reliever GREATEST(0, … floors are still there, so only a check anchored
    // on each column's own expression catches it.
    { name: 'CONTROL postcondition catches the floor coming off regular_ds_count only (real body)',
      payload: noDsFloorPayload,
      check: VERIFY,
      expectError: 'lost the per-shift floor on regular_ds_count' },
    { name: 'CONTROL postcondition catches the floor coming off regular_ns_count only (real body)',
      payload: noNsFloorPayload,
      check: VERIFY,
      expectError: 'lost the per-shift floor on regular_ns_count' },
    { name: 'CONTROL postcondition catches both floors coming off (real body)',
      payload: noFloorPayload,
      check: VERIFY,
      expectError: '2 postcondition(s) failed' },
  ],
}
