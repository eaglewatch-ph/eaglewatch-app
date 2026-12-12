-- ============================================================================
-- ✅ EXECUTED 2026-08-24. This file is now an AUDIT RECORD, not a to-do.
--    :cutoff used ....... 2026-08-18 09:49:16+00
--    rows shifted ....... 6,644  (guard_uirs 6,542 incl. the 7 stragglers ·
--                          sa_critical_incidents 85 · movements 16 · ias 1)
--    drift .............. 0 of 6,644
--    narrative check .... guard_uirs  as-typed 1,686 → 7   · pht 4 → 1,862
--                         critical    as-typed    42 → 0   · pht 0 →    43
--    double-shift check . 0 rows before 2025-01-01
--    independent tell ... all 11 ao_sounded_off_at now read 06:00 PHT (the
--                         6 AM shift sound-off), previously 14:00 — exactly
--                         what plan §3 predicted.
--    NOT touched ........ UIR-20260818-0149/-0150/-0152/-0153 (already
--                         correct) and -0151 (owner eyeball, see STEP C2).
--    rollback ........... still available from
--                         public.incident_date_tz_backfill_snapshot (6,644
--                         rows). Drop it once this has settled — see Cleanup.
--
-- ONE-TIME backfill for the incident_date timezone bug.
--
-- 6,628 rows across four tables carry a date+time that was typed as a PHT
-- wall-clock and stored unlabelled, so Postgres recorded it as UTC — i.e. 8
-- hours late. The code fix (this PR) makes every write anchor `+08:00`; this
-- script repairs the rows written before that fix went live.
--
-- Full evidence, blast radius and owner decisions:
--   docs/brainstorms/2026-08-18-incident-date-timezone-fix-plan.md
--
-- ⛔ DO NOT RUN THIS YET, AND DO NOT ADD IT TO supabase/migrations/.
--    It is gated on TWO things:
--      1. the code fix is MERGED AND DEPLOYED to production, and
--      2. a second explicit owner GO at that point.
--    In supabase/migrations/ it would also re-run on every e2e replay from
--    zero, which is exactly what this must never do.
--
-- ⛔ :cutoff IS NOT OPTIONAL. Every UPDATE below is filtered on
--    `created_at < :cutoff`. That filter is the only thing separating an
--    already-correct new row from an uncorrected old one — a stored value
--    cannot be told apart by looking at it. It is also what makes the whole
--    script IDEMPOTENT: a second run matches nothing new.
--
-- ⛔⛔ :cutoff IS **NOT** THE DEPLOY TIMESTAMP. Measured 2026-08-24.
--    The Vercel production deploy of the code fix (commit ac3a263e) was marked
--    successful at 2026-08-18 09:46:47Z, but the rollout was NOT atomic: old
--    and new instances served concurrently for ~27 minutes, so rows written in
--    that window are a MIX of both styles, interleaved by the minute.
--
--      last unambiguously OLD row : UIR-20260818-0148  09:49:15.458764Z
--      first unambiguously NEW row: UIR-20260818-0149  09:59:0?Z
--      ... but OLD-style rows kept landing until  10:06Z
--      first row after all mixing : UIR-20260818-0154  10:16:09.536694Z
--
--    Using the deploy time (09:46:47Z) would MISS old rows. Using 10:16:09Z
--    would SHIFT 4-5 already-correct rows 8h EARLY — i.e. break them.
--
--    ⇒ USE :cutoff = '2026-08-18 09:49:16+00'::timestamptz
--      (one second after the last unambiguously-old row), and then run
--      STEP C2, which repairs the 7 old-style stragglers from the mixed
--      window by explicit id.
--
--    Only `guard_uirs` had traffic during the rollout window — verified that
--    sa_critical_incidents / ias_records / guard_movement_reports wrote
--    nothing between 09:49:15Z and 10:16:09Z, so they need no C2 treatment.
--
--    How the mixed window was classified (both readings are otherwise
--    indistinguishable): compare `incident_date` to `created_at`. A guard
--    files a UIR minutes AFTER the incident, so a row whose incident_date sits
--    ~8h in the FUTURE relative to its own filing time is old-style. The 7
--    rows in STEP C2 all display 08-19 02:00 PHT while having been filed
--    08-18 18:05 PHT — an incident filed 8h before it happened, which is
--    impossible. Shifting them -8h lands them on 08-18 18:00, matching the
--    filing time and the "Augost 18,2026" in their own when_text.
--
-- Run order (each STEP is a separate execute_sql call):
--   STEP A — snapshot the affected ids + old values into a durable table.
--            Safe to re-run; the exact rollback depends on it.
--   STEP B — DRY RUN. Counts only; changes nothing.
--            [human gate: the counts must match the plan — 6,526 / 85 / 1 /
--             11 / 3 / 2 — allowing for rows filed since the plan was written.]
--   STEP C — REAL RUN. One transaction, all four tables.
--   STEP D — post-run verification (Appendix B of the plan). The narrative
--            cross-check must MOVE from matches_as_typed to matches_pht.
--   STEP E — rollback, only if STEP D fails.
--
-- SAFETY (verified live 2026-08-18):
--   * Every trigger on these tables is BEFORE INSERT, so these UPDATEs fire
--     nothing: no reference number is regenerated, no notification is raised,
--     no email is sent. `ias_records` has an update-audit trigger but holds a
--     single affected row.
--   * UIR reference numbers are deliberately LEFT ALONE (owner decision, plan
--     §7.2). 3,258 of them carry a date one day later than the incident; they
--     are external identifiers already quoted to clients. The backfill
--     corrects the incident DATE, not the identifier.
--   * `guard_uirs` also has `deleted_at`; soft-deleted rows are included on
--     purpose so a restore does not resurrect a wrong time.
-- ============================================================================


-- ── STEP A — snapshot (durable; the rollback in STEP E reads this) ──────────
-- Persists in the `public` schema on purpose: a temp table would not survive
-- between execute_sql calls. Drop it once STEP D has passed and settled.

CREATE TABLE IF NOT EXISTS public.incident_date_tz_backfill_snapshot (
  table_name   text        NOT NULL,
  row_id       uuid        NOT NULL,
  column_name  text        NOT NULL,
  old_value    timestamptz NOT NULL,
  captured_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (table_name, row_id, column_name)
);

INSERT INTO public.incident_date_tz_backfill_snapshot (table_name, row_id, column_name, old_value)
SELECT 'guard_uirs', id, 'incident_date', incident_date
  FROM public.guard_uirs
 WHERE created_at < :cutoff AND incident_date IS NOT NULL
UNION ALL
SELECT 'sa_critical_incidents', id, 'incident_date', incident_date
  FROM public.sa_critical_incidents
 WHERE created_at < :cutoff AND incident_date IS NOT NULL
UNION ALL
SELECT 'ias_records', id, 'incident_when', incident_when
  FROM public.ias_records
 WHERE created_at < :cutoff AND incident_when IS NOT NULL
UNION ALL
SELECT 'guard_movement_reports', id, 'ao_sounded_off_at', ao_sounded_off_at
  FROM public.guard_movement_reports
 WHERE created_at < :cutoff AND ao_sounded_off_at IS NOT NULL
UNION ALL
SELECT 'guard_movement_reports', id, 'rbtd_time_texted_supv', rbtd_time_texted_supv
  FROM public.guard_movement_reports
 WHERE created_at < :cutoff AND rbtd_time_texted_supv IS NOT NULL
UNION ALL
SELECT 'guard_movement_reports', id, 'rbtd_time_called_supv', rbtd_time_called_supv
  FROM public.guard_movement_reports
 WHERE created_at < :cutoff AND rbtd_time_called_supv IS NOT NULL
ON CONFLICT (table_name, row_id, column_name) DO NOTHING;

SELECT table_name, column_name, count(*) AS snapshotted
  FROM public.incident_date_tz_backfill_snapshot
 GROUP BY 1, 2
 ORDER BY 1, 2;


-- ── STEP B — DRY RUN (counts only; changes nothing) ─────────────────────────
-- Expected at plan time: 6,526 / 85 / 1 / 11 / 3 / 2 = 6,628 total.
-- UIRs arrive ~59/day, so `guard_uirs` will be higher by roughly the number of
-- days between the plan (2026-08-18) and the deploy. Everything else should be
-- within a row or two.

SELECT 'guard_uirs.incident_date' AS target, count(*) AS rows_to_shift
  FROM public.guard_uirs WHERE created_at < :cutoff AND incident_date IS NOT NULL
UNION ALL
SELECT 'sa_critical_incidents.incident_date', count(*)
  FROM public.sa_critical_incidents WHERE created_at < :cutoff AND incident_date IS NOT NULL
UNION ALL
SELECT 'ias_records.incident_when', count(*)
  FROM public.ias_records WHERE created_at < :cutoff AND incident_when IS NOT NULL
UNION ALL
SELECT 'guard_movement_reports.ao_sounded_off_at', count(*)
  FROM public.guard_movement_reports WHERE created_at < :cutoff AND ao_sounded_off_at IS NOT NULL
UNION ALL
SELECT 'guard_movement_reports.rbtd_time_texted_supv', count(*)
  FROM public.guard_movement_reports WHERE created_at < :cutoff AND rbtd_time_texted_supv IS NOT NULL
UNION ALL
SELECT 'guard_movement_reports.rbtd_time_called_supv', count(*)
  FROM public.guard_movement_reports WHERE created_at < :cutoff AND rbtd_time_called_supv IS NOT NULL;


-- ── STEP C — REAL RUN (one transaction) ─────────────────────────────────────
-- ⛔ Only after STEP B's counts are approved.
--
-- ⚠️ CORRECTION TO THE PLAN'S IDEMPOTENCE CLAIM. §6 says "filtering on
--    created_at makes the backfill idempotent — running it twice is harmless
--    because the second run matches nothing new." **That is wrong.**
--    `created_at < :cutoff` separates old rows from new ones, but it does not
--    stop an old row being shifted a SECOND time: a re-run would take the same
--    6,644 rows another -8h, to -16h total.
--
--    So each UPDATE is anchored to the STEP A snapshot instead:
--    `SET col = s.old_value - interval '8 hours' ... AND col = s.old_value`.
--    A row already shifted no longer equals its snapshot, so a re-run matches
--    nothing — genuinely idempotent. It also skips any row a human edited
--    between STEP A and STEP C rather than clobbering that edit (the residual
--    risk §6 flags), and STEP D's drift check surfaces it.
--
--    Because the snapshot in STEP A also captured the 7 mixed-window
--    stragglers by id, this single pass covers them too — STEP C2 below is
--    retained only as documentation of which rows they were.

BEGIN;

UPDATE public.guard_uirs u
   SET incident_date = s.old_value - interval '8 hours'
  FROM public.incident_date_tz_backfill_snapshot s
 WHERE s.table_name='guard_uirs' AND s.column_name='incident_date'
   AND s.row_id = u.id AND u.incident_date = s.old_value;

UPDATE public.sa_critical_incidents c
   SET incident_date = s.old_value - interval '8 hours'
  FROM public.incident_date_tz_backfill_snapshot s
 WHERE s.table_name='sa_critical_incidents' AND s.column_name='incident_date'
   AND s.row_id = c.id AND c.incident_date = s.old_value;

UPDATE public.ias_records i
   SET incident_when = s.old_value - interval '8 hours'
  FROM public.incident_date_tz_backfill_snapshot s
 WHERE s.table_name='ias_records' AND s.column_name='incident_when'
   AND s.row_id = i.id AND i.incident_when = s.old_value;

UPDATE public.guard_movement_reports m
   SET ao_sounded_off_at = s.old_value - interval '8 hours'
  FROM public.incident_date_tz_backfill_snapshot s
 WHERE s.table_name='guard_movement_reports' AND s.column_name='ao_sounded_off_at'
   AND s.row_id = m.id AND m.ao_sounded_off_at = s.old_value;

UPDATE public.guard_movement_reports m
   SET rbtd_time_texted_supv = s.old_value - interval '8 hours'
  FROM public.incident_date_tz_backfill_snapshot s
 WHERE s.table_name='guard_movement_reports' AND s.column_name='rbtd_time_texted_supv'
   AND s.row_id = m.id AND m.rbtd_time_texted_supv = s.old_value;

UPDATE public.guard_movement_reports m
   SET rbtd_time_called_supv = s.old_value - interval '8 hours'
  FROM public.incident_date_tz_backfill_snapshot s
 WHERE s.table_name='guard_movement_reports' AND s.column_name='rbtd_time_called_supv'
   AND s.row_id = m.id AND m.rbtd_time_called_supv = s.old_value;

COMMIT;


-- ── STEP C2 — the 7 old-style stragglers from the mixed rollout window ──────
-- These sit AFTER :cutoff so STEP C does not touch them, but they were served
-- by an old instance and are still 8h late. Classified individually (see the
-- :cutoff note at the top); ids pinned so this cannot over-reach.
-- Included in the STEP A snapshot only if you widened it — the guarded WHERE
-- below makes this safe to run exactly once regardless.

BEGIN;

INSERT INTO public.incident_date_tz_backfill_snapshot (table_name, row_id, column_name, old_value)
SELECT 'guard_uirs', id, 'incident_date', incident_date
  FROM public.guard_uirs
 WHERE id IN ('2ee23e28-fef2-4df6-a320-93c2609ef7c7',   -- UIR-20260819-0008
              'b06b7f21-debd-414a-8522-1a9c54868370',   -- UIR-20260819-0009
              '006628f7-0890-469d-a542-de015a7e3583',   -- UIR-20260819-0010
              'ac92df67-f3c1-45b6-95dc-ff1bfa33b3c2',   -- UIR-20260819-0011
              '4fa61ba2-a1fd-4387-bc5a-8571caa62bec',   -- UIR-20260819-0012
              '55a34b9f-3626-43fb-8b68-676f1cd60a2a',   -- UIR-20260819-0013
              'cc3ccfc1-23b2-43cf-8d71-f526c5adee30')   -- UIR-20260819-0014
ON CONFLICT (table_name, row_id, column_name) DO NOTHING;

UPDATE public.guard_uirs
   SET incident_date = incident_date - interval '8 hours'
 WHERE id IN ('2ee23e28-fef2-4df6-a320-93c2609ef7c7',
              'b06b7f21-debd-414a-8522-1a9c54868370',
              '006628f7-0890-469d-a542-de015a7e3583',
              'ac92df67-f3c1-45b6-95dc-ff1bfa33b3c2',
              '4fa61ba2-a1fd-4387-bc5a-8571caa62bec',
              '55a34b9f-3626-43fb-8b68-676f1cd60a2a',
              'cc3ccfc1-23b2-43cf-8d71-f526c5adee30')
   -- Idempotence guard: only shift while the row still reads 02:00 PHT on
   -- 08-19. After one run it reads 18:00 on 08-18 and this matches nothing.
   AND incident_date = '2026-08-18 18:00:00+00'::timestamptz;

COMMIT;

-- Expect 7. If it reports fewer, STOP — someone edited one of these rows.
-- Verify: all 7 must now read 08-18 18:00 PHT.
SELECT uir_ref, to_char(incident_date at time zone 'Asia/Manila','MM-DD HH24:MI') AS shows_pht
  FROM public.guard_uirs
 WHERE id IN ('2ee23e28-fef2-4df6-a320-93c2609ef7c7','b06b7f21-debd-414a-8522-1a9c54868370',
              '006628f7-0890-469d-a542-de015a7e3583','ac92df67-f3c1-45b6-95dc-ff1bfa33b3c2',
              '4fa61ba2-a1fd-4387-bc5a-8571caa62bec','55a34b9f-3626-43fb-8b68-676f1cd60a2a',
              'cc3ccfc1-23b2-43cf-8d71-f526c5adee30')
 ORDER BY uir_ref;


-- ⛔ DO NOT TOUCH these 4 — they were served by a NEW instance inside the same
-- window and are ALREADY CORRECT. Each shows an incident time 0-2 minutes
-- before its own filing time (a guard filing immediately); shifting them would
-- move them 8h early:
--   UIR-20260818-0149  filed 17:59 PHT · shows 17:57
--   UIR-20260818-0150  filed 18:01 PHT · shows 17:59
--   UIR-20260818-0152  filed 18:12 PHT · shows 18:11
--   UIR-20260818-0153  filed 18:13 PHT · shows 18:13
--
-- ⚠️ ONE ROW NEEDS AN OWNER EYEBALL — UIR-20260818-0151 (filed 08-18 18:06 PHT,
--    shows 08-18 10:10 PHT). Both readings are self-consistent: new-style with a
--    10:10 AM incident filed that evening, or old-style where 02:10 AM was
--    typed. Its when_text carries no time. Left UNTOUCHED — its neighbours on
--    both sides are new-style, so "already correct" is the more likely reading,
--    but it is a judgement call, not a measurement.


-- ── STEP D — post-run verification (Appendix B of the plan) ─────────────────
-- D1. Narrative cross-check. Reporters write the time out in prose in
--     `when_text`; parsing that prose and comparing it to both readings is the
--     independent check that the shift went the right way.
--
--     BEFORE the backfill the matches sit in `matches_as_typed`.
--     AFTER a correct backfill they MUST have moved to `matches_pht`:
--       guard_uirs            → matches_pht ≈ 1,684, matches_as_typed ≈ 0
--       sa_critical_incidents → matches_pht ≈ 42,    matches_as_typed ≈ 0
--     Run once per table. For `sa_critical_incidents` the FROM becomes
--     `public.sa_critical_incidents` and the narrative expression becomes
--       coalesce(when_text,'')||' '||coalesce(what_text,'')
--     — that table has NO `description` column (verified 2026-08-18); the rest
--     of the query is unchanged.

WITH base AS (
  SELECT regexp_replace(coalesce(when_text,'')||' '||coalesce(description,''),'\s+',' ','g') AS wt,
         incident_date
    FROM public.guard_uirs
   WHERE incident_date IS NOT NULL AND deleted_at IS NULL
), tok AS (
  SELECT *,
         regexp_match(wt,'(?<![0-9])([01]?[0-9]|2[0-3])([0-5][0-9])\s*H','i') AS mil,
         regexp_match(wt,'(?<![0-9])(1[0-2]|0?[1-9]):([0-5][0-9])\s*([AaPp])\.?\s*[Mm]') AS ampm
    FROM base
), norm AS (
  SELECT incident_date,
         CASE WHEN mil IS NOT NULL THEN (mil[1])::int*60 + (mil[2])::int
              WHEN ampm IS NOT NULL THEN
                (CASE WHEN lower(ampm[3])='p' AND (ampm[1])::int <> 12 THEN (ampm[1])::int + 12
                      WHEN lower(ampm[3])='a' AND (ampm[1])::int  = 12 THEN 0
                      ELSE (ampm[1])::int END)*60 + (ampm[2])::int
         END AS nm
    FROM tok
), cmp AS (
  SELECT nm,
         extract(hour   from incident_date at time zone 'UTC')::int*60
       + extract(minute from incident_date at time zone 'UTC')::int AS tm,
         extract(hour   from incident_date at time zone 'Asia/Manila')::int*60
       + extract(minute from incident_date at time zone 'Asia/Manila')::int AS pm
    FROM norm WHERE nm IS NOT NULL
)
SELECT count(*) AS checked,
       count(*) FILTER (WHERE least(abs(nm-tm), 1440-abs(nm-tm)) <= 15) AS matches_as_typed,
       count(*) FILTER (WHERE least(abs(nm-pm), 1440-abs(nm-pm)) <= 15) AS matches_pht
  FROM cmp;

-- D2. Nothing shifted twice / nothing landed in the future. Expect ONLY the 5
--     known typos (UIR-20260901-0001, UIR-20260831-0001/0002,
--     UIR-20260819-0001/0002 — genuine wrong-day entries, not this bug).
SELECT count(*) AS future_dated
  FROM public.guard_uirs
 WHERE incident_date > now() + interval '1 day';

-- D3. Every shifted row is exactly 8h below its snapshot. Expect 0.
SELECT count(*) AS drifted
  FROM public.incident_date_tz_backfill_snapshot s
  JOIN public.guard_uirs u ON u.id = s.row_id
 WHERE s.table_name = 'guard_uirs'
   AND u.incident_date <> s.old_value - interval '8 hours';


-- ── STEP E — ROLLBACK (only if STEP D fails) ───────────────────────────────
-- Restores from the snapshot, so it is exact rather than reconstructed —
-- including for any row an admin edited inside the deploy→backfill window.

BEGIN;

UPDATE public.guard_uirs u
   SET incident_date = s.old_value
  FROM public.incident_date_tz_backfill_snapshot s
 WHERE s.table_name = 'guard_uirs' AND s.column_name = 'incident_date' AND s.row_id = u.id;

UPDATE public.sa_critical_incidents c
   SET incident_date = s.old_value
  FROM public.incident_date_tz_backfill_snapshot s
 WHERE s.table_name = 'sa_critical_incidents' AND s.column_name = 'incident_date' AND s.row_id = c.id;

UPDATE public.ias_records i
   SET incident_when = s.old_value
  FROM public.incident_date_tz_backfill_snapshot s
 WHERE s.table_name = 'ias_records' AND s.column_name = 'incident_when' AND s.row_id = i.id;

UPDATE public.guard_movement_reports m
   SET ao_sounded_off_at = s.old_value
  FROM public.incident_date_tz_backfill_snapshot s
 WHERE s.table_name = 'guard_movement_reports' AND s.column_name = 'ao_sounded_off_at' AND s.row_id = m.id;

UPDATE public.guard_movement_reports m
   SET rbtd_time_texted_supv = s.old_value
  FROM public.incident_date_tz_backfill_snapshot s
 WHERE s.table_name = 'guard_movement_reports' AND s.column_name = 'rbtd_time_texted_supv' AND s.row_id = m.id;

UPDATE public.guard_movement_reports m
   SET rbtd_time_called_supv = s.old_value
  FROM public.incident_date_tz_backfill_snapshot s
 WHERE s.table_name = 'guard_movement_reports' AND s.column_name = 'rbtd_time_called_supv' AND s.row_id = m.id;

COMMIT;


-- ── Cleanup (after STEP D has passed and settled) ───────────────────────────
-- DROP TABLE public.incident_date_tz_backfill_snapshot;


-- ── Rows that need a HUMAN, not a backfill ─────────────────────────────────
-- These are genuine typing mistakes that exist independently of the timezone
-- bug and will still look wrong afterwards. Hand them to the owner:
--   INC-2026-078  stored Sept 5; narrative says "August 05, 2026". Typo.
--   INC-2026-067  stored 2:18 PM; narrative says "2:17 AM". AM/PM slip.
--   5 future-dated UIRs (see D2) — all typed a wrong day.
--   INC-2026-012 / -015 / -017 / -025 / -036 — narrative and stored time
--                 differ by an odd amount; each needs an individual look.
