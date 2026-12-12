-- supabase/migrations/20261020100001_sa_soundoff_guards.sql
--
-- SA sound-off guards, migration D-a (plan docs/superpowers/plans/2026-10-19-sa-soundoff-guards-plan.md, rev 4;
-- follow-ups 2-4 of PR #1523). Compatible with the CURRENT app (an old app + this database fails closed).
--
-- Sections (each marked, the sql-arms spec slices them):
--   0. sa_manila_period_settled(sa, instant)  the Manila-period "settled" predicate, one SQL copy (TS twin: lib/sa-payroll/submitted-window.ts)
--      sa_engine_open_start_at(sa, instant)    the Start an End filed at that instant would PAIR with in the duty engine (TS twin: buildDutyLedger)
--   1. enforce_sa_soundoff_end_open_start()   the SA insert trigger, now with the settled check UNDER the per-SA lock + Start / day-off rules
--   2. a0_sa_soundoff_settled_freeze          the database backstop: no pay-relevant UPDATE / DELETE of a settled period's sound-off, any role
--   3. LOCKED WRITES: sa_soundoff_edit_version + edit / retag / own-Trash functions, and the duplicate-page functions with the per-SA locks
--
-- "SETTLED" (Manila period): the DMC of the payroll period that CONTAINS the row's PHT date (start_date..end_date) has submitted_at
-- set OR review_status <> 'pending' (the twin predicate of submit_sa_payroll_dmc). Twin-aware: payroll_periods holds two rows per window
-- (batch twins) and a DMC may sit on either, so ANY settled DMC of the SA whose period contains the date settles it. Not the PADDED
-- rule of sa_correction_settled_periods (admin tools): a pad-zone row of an adjacent period stays usable for the SA.
--
-- LOCKS: replacing a function takes no table lock. The new trigger on the hot sa_soundoffs is created with CREATE OR REPLACE TRIGGER
-- inside a DO block that sets lock_timeout (3 s, a top-level SET LOCAL is a no-op when applied statement by statement); if the wait
-- times out nothing applied, re-apply in a quiet minute (every statement is idempotent). Precedent: 20261014140200.

-- BEGIN SOUNDOFF GUARDS
-- ======================================================================================================================
-- 0. The Manila-period settled predicate
-- ======================================================================================================================
CREATE OR REPLACE FUNCTION public.sa_manila_period_settled(p_sa_id uuid, p_at timestamptz)
RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp
AS $$
  -- The period code (start date when the period has no code) of a settled DMC of this SA whose period contains the PHT date of
  -- p_at; NULL when none. min() so twins / two settled DMCs of one window report one deterministic code.
  SELECT min(coalesce(p.period_code, p.start_date::text))
  FROM public.sa_payroll_dmcs d
  JOIN public.payroll_periods p ON p.id = d.payroll_period_id
  WHERE d.sa_id = p_sa_id
    AND (d.submitted_at IS NOT NULL OR d.review_status <> 'pending')
    AND timezone('Asia/Manila', p_at)::date BETWEEN p.start_date AND p.end_date
$$;

REVOKE EXECUTE ON FUNCTION public.sa_manila_period_settled(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sa_manila_period_settled(uuid, timestamptz) TO service_role;

-- The Start an End filed at p_at would pair with, per the duty engine (lib/sa-payroll/duty-ledger.ts, buildDutyLedger): the SA's live
-- Start / End rows (status <> 'day_off') in submitted_at, id order; an End clears the open Start; a Start with none open opens; a Start
-- MORE than 24 h after the open one replaces it (the old one can never pair: flushed as unpaired); a Start within 24 h of it is a stray
-- (the FIRST stays open). The End pairs only when p_at is within 24 h of the open Start, the boundary INCLUDED (the engine's
-- `ev.t - open.t <= DAY24_MS`). Rows at or after p_at are not seen. Zero rows = the End pairs with nothing. Only the rows from the last
-- live End on are walked: an End resets the state, so earlier history cannot matter. Golden file shared with the TS engine:
-- scripts/sql-arms/fixtures/20261020-sa-open-start-parity.json.
CREATE OR REPLACE FUNCTION public.sa_engine_open_start_at(p_sa_id uuid, p_at timestamptz)
RETURNS TABLE (open_id uuid, open_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public, pg_temp
AS $$
DECLARE
  v_from timestamptz;
  v_id   uuid;
  v_at   timestamptz;
  r      record;
BEGIN
  SELECT max(e.submitted_at) INTO v_from
  FROM public.sa_soundoffs e
  WHERE e.sa_id = p_sa_id AND e.type = 'end' AND e.deleted_at IS NULL AND e.status IS DISTINCT FROM 'day_off'
    AND e.submitted_at < p_at;
  FOR r IN
    SELECT s.id, s.type, s.submitted_at
    FROM public.sa_soundoffs s
    WHERE s.sa_id = p_sa_id AND s.type IN ('start', 'end') AND s.deleted_at IS NULL AND s.status IS DISTINCT FROM 'day_off'
      AND s.submitted_at < p_at AND (v_from IS NULL OR s.submitted_at >= v_from)
    ORDER BY s.submitted_at, s.id
  LOOP
    IF r.type = 'end' THEN
      v_id := NULL; v_at := NULL;
    ELSIF v_at IS NULL THEN
      v_id := r.id; v_at := r.submitted_at;
    ELSIF r.submitted_at - v_at > interval '24 hours' THEN
      v_id := r.id; v_at := r.submitted_at;
    END IF;   -- else a stray Start: the first stays open
  END LOOP;
  IF v_at IS NOT NULL AND p_at - v_at <= interval '24 hours' THEN
    open_id := v_id; open_at := v_at;
    RETURN NEXT;
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.sa_engine_open_start_at(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sa_engine_open_start_at(uuid, timestamptz) TO service_role;

-- ======================================================================================================================
-- 1. The SA insert trigger: settled check under the lock, then the Start / day-off / End rules
-- ======================================================================================================================
-- Same function name, trigger name (a_sa_soundoff_end_open_start), SECURITY DEFINER and SET clause as 20261014140200. Gate unchanged:
-- role `authenticated` AND the caller IS the record (user_id / linked_user_ids); service_role, cron, migrations and inserts for
-- another SA's record are never checked. Order inside: advisory lock -> Manila-settled check on NEW.submitted_at -> by type.
-- Because the check runs after the lock, a Submit holding the lock is waited for and its committed DMC is seen (READ COMMITTED:
-- the check is a fresh statement). Refusals (all P0001, fixed message; DETAIL = the period code for sa_settled_window):
--   sa_settled_window      the row's own PHT day is in a settled period; or an End whose open Start lies in a settled period
--                          (closing a settled period's duty changes its pay: the SA asks for a correction)
--   sa_end_start_changed   End with no open Start (as before)
--   sa_start_already_open  Start while a Start is open
--   sa_day_off_open_start  day-off while a Start is open
-- "Open Start" (for the Start / day-off / End-needs-a-Start rules) = findOpenSaStart: the latest non-deleted Start of the SA with no later
-- non-deleted End. The overnight rule asks the duty engine instead (sa_engine_open_start_at, 24 h rule).
CREATE OR REPLACE FUNCTION public.enforce_sa_soundoff_end_open_start()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role     text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
  v_uid      uuid := (SELECT auth.uid());
  v_start_at timestamptz;
  v_open     boolean;
  v_code     text;
BEGIN
  -- service_role / no-JWT callers (4a apply, merge, imports, migrations) are never checked.
  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;
  -- Only lock for a record the caller IS: an insert for anyone else must not be able to queue on another SA's lock.
  IF v_uid IS NULL OR NOT EXISTS (SELECT 1 FROM public.employees e
                                  WHERE e.id = NEW.sa_id
                                    AND (e.user_id = v_uid OR v_uid = ANY (e.linked_user_ids))) THEN
    RETURN NEW;
  END IF;
  -- SAME per-SA key as submit_sa_payroll_dmc / apply / revert / guarded trash / the M-1 cap trigger.
  PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || NEW.sa_id::text));
  -- Settled check UNDER the lock, on a fresh snapshot: a Submit that held the lock has committed its DMC by now.
  v_code := public.sa_manila_period_settled(NEW.sa_id, NEW.submitted_at);
  IF v_code IS NOT NULL THEN
    RAISE EXCEPTION 'sa_settled_window' USING ERRCODE = 'P0001', DETAIL = v_code;
  END IF;
  -- The open Start (findOpenSaStart: the latest live Start), also on a fresh snapshot.
  SELECT s.submitted_at INTO v_start_at
  FROM public.sa_soundoffs s
  WHERE s.sa_id = NEW.sa_id AND s.type = 'start' AND s.deleted_at IS NULL
  ORDER BY s.submitted_at DESC
  LIMIT 1;
  v_open := v_start_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.sa_soundoffs s
                                                    WHERE s.sa_id = NEW.sa_id AND s.type = 'end' AND s.deleted_at IS NULL
                                                      AND s.submitted_at > v_start_at);
  IF NEW.type = 'end' THEN
    IF NOT v_open THEN
      RAISE EXCEPTION 'sa_end_start_changed' USING ERRCODE = 'P0001';
    END IF;
    -- Overnight rule: the Start this End PAIRS with lies in a settled period -> a correction request, not an End. Which Start that is
    -- is the duty engine's call (sa_engine_open_start_at = buildDutyLedger's pairing): the FIRST of several consecutive Starts within
    -- 24 h (the later ones are strays: Start 15th 23:00 settled, stray Start 16th 00:00, End 16th 01:00), a Start more than 24 h after
    -- it REPLACES it, and an End more than 24 h after the open Start pairs with nothing (a forgotten End of a settled day does not
    -- block the later duties).
    SELECT public.sa_manila_period_settled(NEW.sa_id, o.open_at) INTO v_code
    FROM public.sa_engine_open_start_at(NEW.sa_id, NEW.submitted_at) o;
    IF v_code IS NOT NULL THEN
      RAISE EXCEPTION 'sa_settled_window' USING ERRCODE = 'P0001', DETAIL = v_code;
    END IF;
  ELSIF NEW.type = 'start' THEN
    IF v_open THEN
      RAISE EXCEPTION 'sa_start_already_open' USING ERRCODE = 'P0001';
    END IF;
  ELSIF NEW.type = 'day_off' THEN
    IF v_open THEN
      RAISE EXCEPTION 'sa_day_off_open_start' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.enforce_sa_soundoff_end_open_start() FROM PUBLIC, anon, authenticated;

-- ======================================================================================================================
-- 2. The freeze backstop: a0_sa_soundoff_settled_freeze (BEFORE UPDATE OR DELETE, every role)
-- ======================================================================================================================
-- Pay-relevant change (G1) of a sound-off whose OWN Manila period is settled is refused: a change to type, status, shift,
-- submitted_at, sa_id or deleted_at (trash / restore), or a hard DELETE of a LIVE row. Allowed: cities, photo / location,
-- updated_at / last_edited_by, and the hard DELETE of an already-trashed row (a Trash purge). For a change of submitted_at or sa_id
-- both the OLD and the NEW place are checked. RAISE sa_settled_window, DETAIL = the period code.
--
-- LOCK-FREE BY DESIGN: an UPDATE holds the row lock before a BEFORE trigger runs, so waiting on the per-SA advisory lock here would
-- invert the order the RPCs use. It is the backstop for writers that do not use the locked functions (Trash restore, future code,
-- direct SQL); the serialized guarantee comes from the locked write functions.
--
-- Employee delete: sa_soundoffs.sa_id ON DELETE CASCADE fires this for every live settled row, so hard-deleting an SA employee who
-- has settled payroll history is REFUSED (today it silently destroys settled pay evidence). An SA with no settled period deletes
-- normally. RI cascades run as the table owner, so a later REVOKE from `authenticated` does not change this.
--
-- OWNER REPAIR OVERRIDE, transaction-bound by construction: the trigger lets a change through only when
-- current_setting('eaglewatch.sa_settled_override', true) = txid_current()::text. The owner sets it INSIDE the repair transaction:
--   BEGIN; SELECT set_config('eaglewatch.sa_settled_override', txid_current()::text, true); <repair>; COMMIT;
-- A plain SET that leaks onto a pooled backend holds an old txid and can never match a later transaction. This is a footgun guard,
-- not authentication (anyone with direct SQL can also disable a trigger); current_user is never used as caller identity here.
CREATE OR REPLACE FUNCTION public.enforce_sa_soundoff_settled_freeze()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_code text;
BEGIN
  IF current_setting('eaglewatch.sa_settled_override', true) = txid_current()::text THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'DELETE' THEN
    -- A purge of an already-trashed row changes no pay.
    IF OLD.deleted_at IS NOT NULL THEN
      RETURN OLD;
    END IF;
    v_code := public.sa_manila_period_settled(OLD.sa_id, OLD.submitted_at);
  ELSE
    IF NEW.type IS NOT DISTINCT FROM OLD.type
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.shift IS NOT DISTINCT FROM OLD.shift
       AND NEW.submitted_at IS NOT DISTINCT FROM OLD.submitted_at
       AND NEW.sa_id IS NOT DISTINCT FROM OLD.sa_id
       AND NEW.deleted_at IS NOT DISTINCT FROM OLD.deleted_at THEN
      RETURN NEW;
    END IF;
    v_code := coalesce(public.sa_manila_period_settled(OLD.sa_id, OLD.submitted_at),
                       public.sa_manila_period_settled(NEW.sa_id, NEW.submitted_at));
  END IF;
  IF v_code IS NOT NULL THEN
    RAISE EXCEPTION 'sa_settled_window' USING ERRCODE = 'P0001', DETAIL = v_code;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.enforce_sa_soundoff_settled_freeze() FROM PUBLIC, anon, authenticated;

DO $trg$ BEGIN   -- inside DO: it carries the lock_timeout
  PERFORM set_config('lock_timeout', '3s', true);
  CREATE OR REPLACE TRIGGER a0_sa_soundoff_settled_freeze
    BEFORE UPDATE OR DELETE ON public.sa_soundoffs
    FOR EACH ROW EXECUTE FUNCTION public.enforce_sa_soundoff_settled_freeze();
END $trg$;

-- ======================================================================================================================
-- Postcondition (house pattern: accumulate, raise once). Reads the catalog, not the repo.
-- ======================================================================================================================
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_first  text;
  v_fn     text;
BEGIN
  -- the helper: INVOKER, pinned search_path, STABLE, executable by service_role only
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.sa_manila_period_settled(uuid, timestamptz)'::regprocedure
                 AND NOT prosecdef AND provolatile = 's' AND proconfig @> ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'sa_manila_period_settled is not STABLE SECURITY INVOKER with a pinned search_path'::text;
  END IF;
  IF has_function_privilege('authenticated', 'public.sa_manila_period_settled(uuid, timestamptz)', 'EXECUTE')
  OR has_function_privilege('anon', 'public.sa_manila_period_settled(uuid, timestamptz)', 'EXECUTE')
  OR NOT has_function_privilege('service_role', 'public.sa_manila_period_settled(uuid, timestamptz)', 'EXECUTE') THEN
    problems := problems || 'sa_manila_period_settled grants are wrong (service_role only)'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
             WHERE p.oid = 'public.sa_manila_period_settled(uuid, timestamptz)'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE') THEN
    problems := problems || 'sa_manila_period_settled is executable by PUBLIC'::text;
  END IF;

  -- the engine-pairing helper: same shape and grants; the 24 h rule must be in its body
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.sa_engine_open_start_at(uuid, timestamptz)'::regprocedure
                 AND NOT prosecdef AND provolatile = 's' AND proconfig @> ARRAY['search_path=public, pg_temp']
                 AND prosrc LIKE '%interval ''24 hours''%') THEN
    problems := problems || 'sa_engine_open_start_at is not STABLE SECURITY INVOKER with a pinned search_path and the 24 h rule'::text;
  END IF;
  IF has_function_privilege('authenticated', 'public.sa_engine_open_start_at(uuid, timestamptz)', 'EXECUTE')
  OR has_function_privilege('anon', 'public.sa_engine_open_start_at(uuid, timestamptz)', 'EXECUTE')
  OR NOT has_function_privilege('service_role', 'public.sa_engine_open_start_at(uuid, timestamptz)', 'EXECUTE')
  OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
             WHERE p.oid = 'public.sa_engine_open_start_at(uuid, timestamptz)'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE') THEN
    problems := problems || 'sa_engine_open_start_at grants are wrong (service_role only)'::text;
  END IF;

  -- the insert trigger (section 1)
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'a_sa_soundoff_end_open_start'
                 AND tgrelid = 'public.sa_soundoffs'::regclass AND tgenabled = 'O'
                 AND tgtype & 1 = 1 AND tgtype & 2 = 2 AND tgtype & 4 = 4) THEN
    problems := problems || 'end-open-start trigger missing, disabled, or not BEFORE INSERT FOR EACH ROW'::text;
  END IF;
  SELECT t.tgname INTO v_first FROM pg_trigger t
  WHERE t.tgrelid = 'public.sa_soundoffs'::regclass AND NOT t.tgisinternal
    AND t.tgtype & 1 = 1 AND t.tgtype & 2 = 2 AND t.tgtype & 4 = 4
  ORDER BY t.tgname COLLATE "C" LIMIT 1;
  IF v_first IS DISTINCT FROM 'a_sa_soundoff_end_open_start' THEN
    problems := problems || format('a BEFORE INSERT row trigger sorts ahead of the SA lock trigger: %s', v_first);
  END IF;

  -- the freeze trigger (section 2): enabled BEFORE UPDATE OR DELETE FOR EACH ROW, and it fires FIRST for both events
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'a0_sa_soundoff_settled_freeze'
                 AND tgrelid = 'public.sa_soundoffs'::regclass AND tgenabled = 'O'
                 AND tgtype & 1 = 1 AND tgtype & 2 = 2 AND tgtype & 8 = 8 AND tgtype & 16 = 16 AND tgtype & 4 = 0) THEN
    problems := problems || 'freeze trigger missing, disabled, or not BEFORE UPDATE OR DELETE FOR EACH ROW'::text;
  END IF;
  FOR v_fn IN SELECT unnest(ARRAY['UPDATE', 'DELETE']) LOOP
    SELECT t.tgname INTO v_first FROM pg_trigger t
    WHERE t.tgrelid = 'public.sa_soundoffs'::regclass AND NOT t.tgisinternal
      AND t.tgtype & 1 = 1 AND t.tgtype & 2 = 2
      AND t.tgtype & (CASE v_fn WHEN 'UPDATE' THEN 16 ELSE 8 END) <> 0
    ORDER BY t.tgname COLLATE "C" LIMIT 1;
    IF v_first IS DISTINCT FROM 'a0_sa_soundoff_settled_freeze' THEN
      problems := problems || format('a BEFORE %s row trigger sorts ahead of the freeze trigger: %s', v_fn, v_first);
    END IF;
  END LOOP;

  -- both trigger functions: DEFINER, pinned search_path, closed to PUBLIC / anon / authenticated; bodies carry the load-bearing calls
  FOR v_fn IN SELECT unnest(ARRAY['enforce_sa_soundoff_end_open_start', 'enforce_sa_soundoff_settled_freeze']) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = ('public.' || v_fn || '()')::regprocedure
                   AND prosecdef AND proconfig @> ARRAY['search_path=public, pg_temp']) THEN
      problems := problems || format('%s is not SECURITY DEFINER with a pinned search_path', v_fn);
    END IF;
    IF has_function_privilege('authenticated', 'public.' || v_fn || '()', 'EXECUTE')
    OR has_function_privilege('anon', 'public.' || v_fn || '()', 'EXECUTE') THEN
      problems := problems || format('%s is executable by a session role', v_fn);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
               WHERE p.oid = ('public.' || v_fn || '()')::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE') THEN
      problems := problems || format('%s is executable by PUBLIC', v_fn);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = ('public.' || v_fn || '()')::regprocedure
                   AND prosrc LIKE '%sa_manila_period_settled%') THEN
      problems := problems || format('%s does not call sa_manila_period_settled', v_fn);
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.enforce_sa_soundoff_end_open_start()'::regprocedure
                 AND prosrc LIKE '%pg_advisory_xact_lock(hashtext(''sa_payroll_sa:''%') THEN
    problems := problems || 'end-open-start function does not take the per-SA advisory lock'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.enforce_sa_soundoff_end_open_start()'::regprocedure
                 AND prosrc LIKE '%sa_engine_open_start_at%') THEN
    problems := problems || 'end-open-start function does not ask the duty-engine pairing helper'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_soundoff_guards postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $post$;
-- END SOUNDOFF GUARDS

-- ======================================================================================================================
-- 3. The locked write functions (plan section 3): Edit, retag, own Trash, and the three duplicate-page functions
-- ======================================================================================================================
-- Service-role only, called by the server action AFTER its gate and the TS duty-engine check (G3). SECURITY INVOKER on purpose
-- (service_role has BYPASSRLS and table grants; definer would add nothing). Lock order = apply_sa_soundoff_correction (20261010100100):
--   1) the per-SA advisory lock(s), ascending by sa_id, 2) the shared 'option_list' lock (every function whose UPDATE lists `cities`,
--   and retag), 3) ONE `ORDER BY s.id FOR UPDATE` over the SA's rows in every affected window UNION the named rows.
-- p_ts is the instant set T the caller fingerprinted (p_expected_fingerprint = sa_soundoff_fingerprint(sa, T), computed by the app on
-- the SAME canonical read the engine judged); the function adds the submitted_at of every named row itself, then re-checks under the
-- locks that each named row still sits at one of the instants the windows came from (a lock-less writer may have moved it).
-- Statuses (jsonb {"status": ...}): edited / retagged / trashed | conflict | invalid | forbidden | submitted_window (+ "periods") | one_day_off.
-- Settled rule UNDER the lock: a SELF actor (the SA's own primary / linked login) -> the Manila-period rule (sa_manila_period_settled, as the
-- insert trigger); an ADMIN-tier actor -> the PADDED rule (sa_correction_settled_periods), because a pad-zone row can change an adjacent
-- settled period's pay.

-- BEGIN LOCKED WRITES
CREATE OR REPLACE FUNCTION public.sa_soundoff_edit_version(s public.sa_soundoffs)
RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp
AS $$
  -- md5 of a fixed-order JSON array over the columns the Edit form can change plus the identity columns, with EXPLICIT UTC formatting
  -- (same normalisation as sa_soundoff_image) so the value never depends on the session TimeZone. Computed DB-side ONLY: the app reads it
  -- with the admin client; a TS twin would disagree on microsecond rows (JS Date keeps milliseconds). Includes `cities`, which the
  -- window fingerprint does not.
  SELECT md5(jsonb_build_array(
           s.type, s.status, s.shift, to_jsonb(s.cities),
           to_char(s.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
           to_char(s.deleted_at   AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
           s.sa_id)::text)
$$;

CREATE OR REPLACE FUNCTION public.sa_soundoff_write_actor(p_actor uuid, p_sa_id uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp
AS $$
  -- 'self' (an ACTIVE profile that is the SA record's primary or linked login) | 'reviewer' (an ACTIVE admin-tier profile that is not the
  -- record's own login) | 'forbidden'. The tier is has_admin_tier_role (never a literal role array). The own-record test is the one the insert
  -- trigger and the FU-9 / FU-10 policies use: user_id OR linked_user_ids.
  SELECT CASE
    WHEN p_actor IS NULL OR p_sa_id IS NULL
      OR NOT EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = p_actor AND pr.status = 'active') THEN 'forbidden'
    WHEN EXISTS (SELECT 1 FROM public.employees e
                 WHERE e.id = p_sa_id AND (e.user_id = p_actor OR p_actor = ANY (e.linked_user_ids))) THEN 'self'
    WHEN EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = p_actor AND public.has_admin_tier_role(pr.roles)) THEN 'reviewer'
    ELSE 'forbidden'
  END
$$;

-- 3a --------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.edit_sa_soundoff_guarded(
  p_actor                uuid,
  p_id                   uuid,
  p_expected_version     text,
  p_expected_fingerprint text,
  p_ts                   timestamptz[],
  p_status               text,
  p_type                 text,
  p_shift                text,
  p_cities               text[]
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp
AS $$
DECLARE
  v_sa     uuid;
  v_row    public.sa_soundoffs%ROWTYPE;
  v_after  public.sa_soundoffs%ROWTYPE;
  v_actor  text;
  v_ts     timestamptz[];
  v_code   text;
  v_codes  text[];
  v_win    jsonb;
  v_cname  text;
BEGIN
  IF p_actor IS NULL OR p_id IS NULL OR p_expected_fingerprint IS NULL THEN
    RAISE EXCEPTION 'edit_sa_soundoff_guarded: actor, sound-off and fingerprint are required' USING ERRCODE = '22023';
  END IF;
  -- no version (the edit page could not read one) is a refusal, never a free pass
  IF p_expected_version IS NULL THEN RETURN jsonb_build_object('status', 'invalid', 'detail', 'version'); END IF;
  -- the shape rules of the Edit form (updateSASoundoff): status follows the type, a day-off carries no shift / cities
  IF p_type IS NULL OR p_type NOT IN ('start', 'end', 'day_off')
     OR p_status IS DISTINCT FROM (CASE WHEN p_type = 'day_off' THEN 'day_off' ELSE 'on_duty' END)
     OR (p_type = 'day_off' AND (p_shift IS NOT NULL OR p_cities IS NOT NULL))
     OR (p_shift IS NOT NULL AND p_shift NOT IN ('DS', 'NS')) THEN
    RETURN jsonb_build_object('status', 'invalid', 'detail', 'shape');
  END IF;

  SELECT s.sa_id INTO v_sa FROM public.sa_soundoffs s WHERE s.id = p_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'conflict', 'detail', 'target_missing'); END IF;

  -- 1) per-SA serialization point (shared with submit_sa_payroll_dmc, apply, revert, the insert trigger, guarded Trash)
  PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || v_sa::text));
  -- 2) option_list BEFORE any sa_soundoffs row lock: the UPDATE below lists `cities` (statement trigger option_list_lock_soundoffs)
  PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));

  v_actor := public.sa_soundoff_write_actor(p_actor, v_sa);
  IF v_actor = 'forbidden' THEN RETURN jsonb_build_object('status', 'forbidden'); END IF;

  -- 3) the SA's rows in every affected window AND the target: ONE id-ordered lock set
  v_ts := coalesce(p_ts, ARRAY[]::timestamptz[])
          || ARRAY(SELECT s.submitted_at FROM public.sa_soundoffs s WHERE s.id = p_id AND s.sa_id = v_sa);
  PERFORM 1 FROM public.sa_soundoffs s
   WHERE (s.sa_id = v_sa
          AND EXISTS (SELECT 1 FROM public.sa_correction_windows(v_ts) w WHERE s.submitted_at >= w.lo AND s.submitted_at < w.hi))
      OR (s.sa_id = v_sa AND s.id = p_id)
   ORDER BY s.id FOR UPDATE;

  -- 4) nothing changed since the form was loaded. The target is re-read now that it is locked.
  SELECT s.* INTO v_row FROM public.sa_soundoffs s WHERE s.id = p_id;
  IF NOT FOUND OR v_row.sa_id IS DISTINCT FROM v_sa OR NOT coalesce(v_row.submitted_at = ANY (v_ts), false) THEN
    RETURN jsonb_build_object('status', 'conflict', 'detail', 'target_missing');
  END IF;
  IF v_row.deleted_at IS NOT NULL THEN RETURN jsonb_build_object('status', 'conflict', 'detail', 'trashed'); END IF;
  -- the version covers `cities`, which the window fingerprint does not
  IF public.sa_soundoff_edit_version(v_row) IS DISTINCT FROM p_expected_version THEN
    RETURN jsonb_build_object('status', 'conflict', 'detail', 'version');
  END IF;
  IF public.sa_soundoff_fingerprint(v_sa, v_ts) IS DISTINCT FROM p_expected_fingerprint THEN
    RETURN jsonb_build_object('status', 'conflict', 'detail', 'sound-offs changed');
  END IF;

  -- 5) settled UNDER the lock: self -> the Manila period of the row; admin tier -> the padded rule
  IF v_actor = 'self' THEN
    v_code := public.sa_manila_period_settled(v_sa, v_row.submitted_at);
    IF v_code IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'submitted_window', 'periods', jsonb_build_array(v_code));
    END IF;
  ELSE
    v_codes := public.sa_correction_settled_periods(v_sa, v_ts);
    IF v_codes IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'submitted_window', 'periods', to_jsonb(v_codes));
    END IF;
  END IF;

  -- 6) write (sub-transaction: a one-day-off clash rolls back only this statement)
  BEGIN
    UPDATE public.sa_soundoffs
       SET status = p_status, type = p_type, shift = p_shift, cities = p_cities, updated_at = now(), last_edited_by = p_actor
     WHERE id = p_id;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_cname = CONSTRAINT_NAME;
    IF v_cname = 'sa_soundoffs_one_day_off_per_pht_day' THEN
      RETURN jsonb_build_object('status', 'one_day_off');
    END IF;
    RAISE;
  END;

  SELECT s.* INTO v_after FROM public.sa_soundoffs s WHERE s.id = p_id;
  SELECT coalesce(jsonb_agg(jsonb_build_object('start', w.start_date, 'end', w.end_date) ORDER BY w.start_date), '[]'::jsonb)
    INTO v_win FROM public.sa_correction_windows(v_ts) w;
  -- images carry `cities` as stored (the option-list trigger canonicalises aliases on write)
  RETURN jsonb_build_object('status', 'edited', 'windows', v_win,
    'before', public.sa_soundoff_image(v_row)   || jsonb_build_object('cities', to_jsonb(v_row.cities)),
    'after',  public.sa_soundoff_image(v_after) || jsonb_build_object('cities', to_jsonb(v_after.cities)));
END;
$$;

-- 3b --------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.retag_sa_soundoff_pair_guarded(
  p_actor                uuid,
  p_start_id             uuid,
  p_end_id               uuid,
  p_expected_fingerprint text,
  p_ts                   timestamptz[]
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp
AS $$
DECLARE
  v_sa     uuid;
  v_sa2    uuid;
  v_s      public.sa_soundoffs%ROWTYPE;
  v_e      public.sa_soundoffs%ROWTYPE;
  v_s2     public.sa_soundoffs%ROWTYPE;
  v_e2     public.sa_soundoffs%ROWTYPE;
  v_actor  text;
  v_ts     timestamptz[];
  v_codes  text[];
  v_rc     bigint;
  v_win    jsonb;
BEGIN
  IF p_actor IS NULL OR p_start_id IS NULL OR p_end_id IS NULL OR p_expected_fingerprint IS NULL THEN
    RAISE EXCEPTION 'retag_sa_soundoff_pair_guarded: actor, both sound-offs and fingerprint are required' USING ERRCODE = '22023';
  END IF;
  IF p_start_id = p_end_id THEN RETURN jsonb_build_object('status', 'invalid', 'detail', 'ids'); END IF;

  -- the SA the pair belongs to (a plain read, only to pick the lock key; re-validated under the locks)
  SELECT s.sa_id INTO v_sa  FROM public.sa_soundoffs s WHERE s.id = p_start_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'invalid', 'detail', 'ids'); END IF;
  SELECT s.sa_id INTO v_sa2 FROM public.sa_soundoffs s WHERE s.id = p_end_id;
  IF NOT FOUND OR v_sa2 IS DISTINCT FROM v_sa THEN RETURN jsonb_build_object('status', 'invalid', 'detail', 'ids'); END IF;

  -- 1) per-SA lock, 2) option_list (shared), 3) rows
  PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || v_sa::text));
  PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));

  -- admin tier, never the SA's own record (a retag is a reviewer tool)
  v_actor := public.sa_soundoff_write_actor(p_actor, v_sa);
  IF v_actor IS DISTINCT FROM 'reviewer' THEN RETURN jsonb_build_object('status', 'forbidden'); END IF;

  v_ts := coalesce(p_ts, ARRAY[]::timestamptz[])
          || ARRAY(SELECT s.submitted_at FROM public.sa_soundoffs s WHERE s.id IN (p_start_id, p_end_id) AND s.sa_id = v_sa);
  PERFORM 1 FROM public.sa_soundoffs s
   WHERE (s.sa_id = v_sa
          AND EXISTS (SELECT 1 FROM public.sa_correction_windows(v_ts) w WHERE s.submitted_at >= w.lo AND s.submitted_at < w.hi))
      OR (s.sa_id = v_sa AND s.id IN (p_start_id, p_end_id))
   ORDER BY s.id FOR UPDATE;

  -- re-read both rows now that they are locked
  SELECT s.* INTO v_s FROM public.sa_soundoffs s WHERE s.id = p_start_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'conflict', 'detail', 'target_missing'); END IF;
  SELECT s.* INTO v_e FROM public.sa_soundoffs s WHERE s.id = p_end_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'conflict', 'detail', 'target_missing'); END IF;
  IF v_s.sa_id IS DISTINCT FROM v_sa OR v_e.sa_id IS DISTINCT FROM v_sa
     OR NOT coalesce(v_s.submitted_at = ANY (v_ts), false) OR NOT coalesce(v_e.submitted_at = ANY (v_ts), false) THEN
    RETURN jsonb_build_object('status', 'conflict', 'detail', 'target_missing');
  END IF;
  IF public.sa_soundoff_fingerprint(v_sa, v_ts) IS DISTINCT FROM p_expected_fingerprint THEN
    RETURN jsonb_build_object('status', 'conflict', 'detail', 'sound-offs changed');
  END IF;

  -- both live Starts of this SA, the first strictly earlier (at the millisecond precision JS compares at); two Ends are NOT a retag
  IF v_s.deleted_at IS NOT NULL OR v_e.deleted_at IS NOT NULL OR v_s.type <> 'start' OR v_e.type <> 'start'
     OR NOT (date_trunc('milliseconds', v_s.submitted_at) < date_trunc('milliseconds', v_e.submitted_at)) THEN
    RETURN jsonb_build_object('status', 'invalid', 'detail', 'shape');
  END IF;

  -- admin tier -> the padded rule
  v_codes := public.sa_correction_settled_periods(v_sa, v_ts);
  IF v_codes IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'submitted_window', 'periods', to_jsonb(v_codes));
  END IF;

  -- all or nothing: ONE statement, and a short count rolls the whole call back (G4)
  UPDATE public.sa_soundoffs
     SET type = CASE WHEN id = p_end_id THEN 'end' ELSE 'start' END, updated_at = now(), last_edited_by = p_actor
   WHERE id IN (p_start_id, p_end_id) AND sa_id = v_sa AND deleted_at IS NULL;
  GET DIAGNOSTICS v_rc = ROW_COUNT;
  IF v_rc <> 2 THEN
    RAISE EXCEPTION 'retag_sa_soundoff_pair_guarded: retagged % of 2 rows, rolled back', v_rc;
  END IF;

  SELECT s.* INTO v_s2 FROM public.sa_soundoffs s WHERE s.id = p_start_id;
  SELECT s.* INTO v_e2 FROM public.sa_soundoffs s WHERE s.id = p_end_id;
  SELECT coalesce(jsonb_agg(jsonb_build_object('start', w.start_date, 'end', w.end_date) ORDER BY w.start_date), '[]'::jsonb)
    INTO v_win FROM public.sa_correction_windows(v_ts) w;
  RETURN jsonb_build_object('status', 'retagged', 'windows', v_win,
    'before', jsonb_build_array(public.sa_soundoff_image(v_s), public.sa_soundoff_image(v_e)),
    'after',  jsonb_build_array(public.sa_soundoff_image(v_s2), public.sa_soundoff_image(v_e2)));
END;
$$;

-- 3c --------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trash_own_sa_soundoffs_guarded(
  p_actor                uuid,
  p_sa_id                uuid,
  p_ids                  uuid[],
  p_expected_fingerprint text,
  p_ts                   timestamptz[]
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor  text;
  v_ts     timestamptz[];
  v_n      bigint;
  v_rc     bigint;
  v_codes  text[];
  v_win    jsonb;
BEGIN
  IF p_actor IS NULL OR p_sa_id IS NULL OR p_expected_fingerprint IS NULL THEN
    RAISE EXCEPTION 'trash_own_sa_soundoffs_guarded: actor, SA and fingerprint are required' USING ERRCODE = '22023';
  END IF;
  IF p_ids IS NULL OR cardinality(p_ids) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'trash_own_sa_soundoffs_guarded: 1 to 200 sound-off ids are required' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(p_ids) x WHERE x IS NULL)
     OR (SELECT count(DISTINCT x) FROM unnest(p_ids) x) <> cardinality(p_ids) THEN
    RAISE EXCEPTION 'trash_own_sa_soundoffs_guarded: sound-off ids must be distinct and non-null' USING ERRCODE = '22023';
  END IF;

  -- 1) per-SA serialization point (a Start insert by the same SA queues here: Trash first -> the insert sees the new open-Start state;
  --    insert first -> the fingerprint below no longer matches and the Trash is a `conflict`, never a split duty)
  PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || p_sa_id::text));

  -- 2) SELF only: the SA's own primary / linked login. An admin's Trash is trash_sa_soundoffs_guarded (migration C).
  v_actor := public.sa_soundoff_write_actor(p_actor, p_sa_id);
  IF v_actor IS DISTINCT FROM 'self' THEN RETURN jsonb_build_object('status', 'forbidden'); END IF;

  -- 3) instants + ONE id-ordered lock set (no option_list: the UPDATE never lists `cities`)
  v_ts := coalesce(p_ts, ARRAY[]::timestamptz[])
          || ARRAY(SELECT s.submitted_at FROM public.sa_soundoffs s WHERE s.id = ANY (p_ids) AND s.sa_id = p_sa_id);
  PERFORM 1 FROM public.sa_soundoffs s
   WHERE (s.sa_id = p_sa_id
          AND EXISTS (SELECT 1 FROM public.sa_correction_windows(v_ts) w WHERE s.submitted_at >= w.lo AND s.submitted_at < w.hi))
      OR (s.sa_id = p_sa_id AND s.id = ANY (p_ids))
   ORDER BY s.id FOR UPDATE;

  -- 4) nothing changed since the caller looked (TOCTOU re-read of the named rows, then the fingerprint)
  IF EXISTS (SELECT 1 FROM public.sa_soundoffs s
              WHERE s.id = ANY (p_ids) AND s.sa_id = p_sa_id AND NOT coalesce(s.submitted_at = ANY (v_ts), false)) THEN
    RETURN jsonb_build_object('status', 'conflict', 'detail', 'sound-offs changed');
  END IF;
  IF public.sa_soundoff_fingerprint(p_sa_id, v_ts) IS DISTINCT FROM p_expected_fingerprint THEN
    RETURN jsonb_build_object('status', 'conflict', 'detail', 'sound-offs changed');
  END IF;

  -- 5) every id is a LIVE sound-off of this SA
  SELECT count(*) INTO v_n FROM public.sa_soundoffs s WHERE s.id = ANY (p_ids) AND s.sa_id = p_sa_id AND s.deleted_at IS NULL;
  IF v_n <> cardinality(p_ids) THEN RETURN jsonb_build_object('status', 'invalid', 'detail', 'ids'); END IF;

  -- 6) the Manila-period rule for each row's own PHT day (self)
  SELECT array_agg(DISTINCT c ORDER BY c) INTO v_codes
    FROM (SELECT public.sa_manila_period_settled(p_sa_id, s.submitted_at) AS c
            FROM public.sa_soundoffs s WHERE s.id = ANY (p_ids) AND s.sa_id = p_sa_id) q
   WHERE c IS NOT NULL;
  -- 6b) the overnight rule, mirrored from the §1 insert trigger: trashing a live End reopens the duty of the Start it closes, and that
  --     Start may lie in an earlier, settled period (Start 15th 23:00, End 16th 01:00, first period submitted). Which Start the End
  --     closes is the duty engine's pairing (sa_engine_open_start_at: first of consecutive Starts, 24 h replace / pair rules), asked
  --     with the End's own instant. Scoped to the paired Start only.
  SELECT array_agg(DISTINCT c ORDER BY c) INTO v_codes
    FROM (SELECT v_codes_in.c FROM unnest(coalesce(v_codes, ARRAY[]::text[])) AS v_codes_in(c)
          UNION
          SELECT public.sa_manila_period_settled(p_sa_id, o.open_at)
            FROM public.sa_soundoffs e
            CROSS JOIN LATERAL public.sa_engine_open_start_at(p_sa_id, e.submitted_at) o
           WHERE e.id = ANY (p_ids) AND e.sa_id = p_sa_id AND e.type = 'end' AND e.deleted_at IS NULL
             -- [R5-B1b] a day_off-status End is invisible to the engine (dropped before pairing), so trashing it reopens nothing; its own
             -- period is still checked by step 6.
             AND e.status IS DISTINCT FROM 'day_off'
             -- [R4-B1] two live Ends of one SA at the same millisecond instant: the engine pairs only the first, which of the two
             -- is loader-dependent, so there is no shared order to copy. A sibling End that stays (not in p_ids) keeps the settled duty
             -- closed whichever one the trash removes, so the trash is not an overnight reopen; refuse only when it takes every live End
             -- at that instant. A day_off-status End does not count as a sibling: the engine drops those rows before pairing (as
             -- sa_engine_open_start_at does above).
             AND NOT EXISTS (SELECT 1 FROM public.sa_soundoffs t
                          WHERE t.sa_id = e.sa_id AND t.type = 'end' AND t.deleted_at IS NULL AND t.status IS DISTINCT FROM 'day_off' AND t.id <> e.id
                            AND date_trunc('milliseconds', t.submitted_at) = date_trunc('milliseconds', e.submitted_at)
                            AND NOT (t.id = ANY (p_ids)))) q
   WHERE c IS NOT NULL;
  IF v_codes IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'submitted_window', 'periods', to_jsonb(v_codes));
  END IF;

  -- 7) all or nothing: ONE statement, and a short count rolls the whole call back
  UPDATE public.sa_soundoffs
     SET deleted_at = now(), deleted_by = p_actor, updated_at = now(), last_edited_by = p_actor
   WHERE id = ANY (p_ids) AND sa_id = p_sa_id AND deleted_at IS NULL;
  GET DIAGNOSTICS v_rc = ROW_COUNT;
  IF v_rc <> cardinality(p_ids) THEN
    RAISE EXCEPTION 'trash_own_sa_soundoffs_guarded: trashed % of % rows, rolled back', v_rc, cardinality(p_ids);
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object('start', w.start_date, 'end', w.end_date) ORDER BY w.start_date), '[]'::jsonb)
    INTO v_win FROM public.sa_correction_windows(v_ts) w;
  RETURN jsonb_build_object('status', 'trashed', 'count', v_rc, 'windows', v_win);
END;
$$;

REVOKE ALL ON FUNCTION public.sa_soundoff_edit_version(public.sa_soundoffs) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sa_soundoff_write_actor(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.edit_sa_soundoff_guarded(uuid, uuid, text, text, timestamptz[], text, text, text, text[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.retag_sa_soundoff_pair_guarded(uuid, uuid, uuid, text, timestamptz[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trash_own_sa_soundoffs_guarded(uuid, uuid, uuid[], text, timestamptz[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sa_soundoff_edit_version(public.sa_soundoffs) TO service_role;
GRANT EXECUTE ON FUNCTION public.sa_soundoff_write_actor(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.edit_sa_soundoff_guarded(uuid, uuid, text, text, timestamptz[], text, text, text, text[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.retag_sa_soundoff_pair_guarded(uuid, uuid, uuid, text, timestamptz[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.trash_own_sa_soundoffs_guarded(uuid, uuid, uuid[], text, timestamptz[]) TO service_role;

-- 3d --------------------------------------------------------------------------------------------------------------------
-- The duplicate-page functions, CREATE OR REPLACE with the SAME signatures, return types, attributes and grants (the latest definitions:
-- 20260928180000 for quick repeats + duplicate copy, 20260930150000 for keep-earliest). What is new, for the sa_soundoffs side only:
--   * the per-SA advisory locks, ascending by sa_id, BEFORE any row lock. For quick repeats (a MIXED guard + SA id set) they are taken at the
--     very TOP, before any guard_soundoffs FOR UPDATE, never at the start of the SA loop [F8];
--   * the candidate set is re-validated after the locks (a row whose sa_id / type / day changed in between is skipped / not_found);
--   * the PADDED settled rule per SA: copy + keep-earliest RAISE 'sa_settled_window' (DETAIL = the period codes, comma separated; an old
--     app sees an RPC error = its existing "nothing was changed" copy, fail-closed), quick repeats SKIP the settled SA's rows;
--   * an interchangeability test under the lock: a row is a deletable copy only when no live row of the opposite pairing type (End for a
--     Start, Start for an End) lies between it and the kept copy, the two instants INCLUDED (an opposite-type row tied with either one counts: the
--     engine orders ties by id, so it may sort between them); otherwise copy RAISEs 'sa_duplicate_not_interchangeable', keep-earliest
--     skips and reports it ('skipped_not_interchangeable_ids'), quick repeats skip it. (The group query alone proves only SA / type / shift / day.)
-- The guard_soundoffs branches are unchanged.
CREATE OR REPLACE FUNCTION public.soundoff_delete_quick_repeats(
  p_delete_ids uuid[],
  p_actor uuid,
  p_max_gap_seconds integer default 60
)
RETURNS TABLE (source text, deleted_id uuid, kept_id uuid)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
declare
  k record;
  v_n integer;
  v_gap integer;
  v_edited boolean;
  v_keep uuid;
  v_locked uuid[];
  v_sa_ids uuid[];
  v_sa uuid;
  v_del_ts timestamptz[];
  v_codes text[];
begin
  if p_actor is null then
    raise exception 'soundoff_delete_quick_repeats: p_actor is required';
  end if;
  if p_max_gap_seconds is null or p_max_gap_seconds < 1 or p_max_gap_seconds > 300 then
    raise exception 'soundoff_delete_quick_repeats: p_max_gap_seconds must be 1..300';
  end if;
  if p_delete_ids is null or cardinality(p_delete_ids) = 0 then
    return;
  end if;

  -- The SAs whose rows this call may delete (a plain read), and their per-SA advisory locks, ascending by sa_id, BEFORE any row lock of
  -- either table: the guard loop below locks guard_soundoffs rows, and an SA lock requested after that would invert the order of every
  -- other writer [F8]. One lock per distinct SA, not per id.
  select coalesce(array_agg(x.sa_id order by x.sa_id), '{}') into v_sa_ids
  from (select distinct s.sa_id from public.sa_soundoffs s
        where s.id = any (p_delete_ids) and s.deleted_at is null) x;
  foreach v_sa in array v_sa_ids loop
    perform pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || v_sa::text));
  end loop;

  for k in
    select distinct s.guard_id, s.type, s.shift,
           case when s.type = 'day_off' then null else s.detachment_id end as det_key,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
    from public.guard_soundoffs s
    where s.id = any (p_delete_ids) and s.deleted_at is null
  loop
    -- Lock and measure in ONE statement: every figure below describes exactly
    -- the locked rows.
    select count(*),
           extract(epoch from max(l.submitted_at) - min(l.submitted_at))::integer,
           bool_or(l.last_edited_by is not null),
           (array_agg(l.id order by (l.photo_url is not null) desc,
                                    (l.latitude is not null and l.longitude is not null) desc,
                                    l.submitted_at, l.id))[1],
           array_agg(l.id)
      into v_n, v_gap, v_edited, v_keep, v_locked
    from (
      select r.id, r.submitted_at, r.photo_url, r.latitude, r.longitude, r.last_edited_by
      from public.guard_soundoffs r
      where r.guard_id = k.guard_id and r.type = k.type and r.shift is not distinct from k.shift
        and (case when r.type = 'day_off' then null else r.detachment_id end) is not distinct from k.det_key
        and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    continue when v_n < 2 or v_gap >= p_max_gap_seconds or v_edited;

    return query
      with u as (
        update public.guard_soundoffs r
           set deleted_at = now(), deleted_by = p_actor
         where r.id = any (v_locked)
           and r.id = any (p_delete_ids)
           and r.id <> v_keep
           and r.deleted_at is null
        returning r.id
      )
      select 'guard'::text, u.id, v_keep from u;
  end loop;

  for k in
    select distinct s.sa_id, s.type, s.shift,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
    from public.sa_soundoffs s
    where s.id = any (p_delete_ids) and s.deleted_at is null
  loop
    -- Re-validation after the locks: a row that moved to an SA whose lock this call does not hold is skipped, never locked.
    continue when not (k.sa_id = any (v_sa_ids));

    select count(*),
           extract(epoch from max(l.submitted_at) - min(l.submitted_at))::integer,
           bool_or(l.last_edited_by is not null),
           (array_agg(l.id order by (l.photo_url is not null) desc,
                                    (l.latitude is not null and l.longitude is not null) desc,
                                    l.submitted_at, l.id))[1],
           array_agg(l.id)
      into v_n, v_gap, v_edited, v_keep, v_locked
    from (
      select r.id, r.submitted_at, r.photo_url, r.latitude, r.longitude, r.last_edited_by
      from public.sa_soundoffs r
      where r.sa_id = k.sa_id and r.type = k.type and r.shift is not distinct from k.shift
        and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    continue when v_n < 2 or v_gap >= p_max_gap_seconds or v_edited;

    -- The rows that would go (locked now): exact copies of the group they were judged in. A SETTLED SA's rows (padded rule, any window
    -- they touch) are skipped: not deleted, not returned (the action reports them as skipped).
    select coalesce(array_agg(r.submitted_at), '{}') into v_del_ts
    from public.sa_soundoffs r
    where r.id = any (v_locked) and r.id = any (p_delete_ids) and r.id <> v_keep and r.deleted_at is null
      and r.sa_id = k.sa_id and r.type = k.type and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
      -- interchangeable with the keeper: no live row of the opposite pairing type lies between them, instants INCLUDED (a Start/End/Start inside the
      -- gap is a real sequence, not a copy; deleting its second Start would orphan the End)
      and not exists (select 1 from public.sa_soundoffs kp, public.sa_soundoffs o
                    where kp.id = v_keep and o.sa_id = r.sa_id and o.deleted_at is null
                      and o.type = case r.type when 'start' then 'end' when 'end' then 'start' end
                      and o.submitted_at >= least(kp.submitted_at, r.submitted_at) and o.submitted_at <= greatest(kp.submitted_at, r.submitted_at));
    continue when cardinality(v_del_ts) = 0;
    v_codes := public.sa_correction_settled_periods(k.sa_id, v_del_ts);
    continue when v_codes is not null;

    return query
      with u as (
        update public.sa_soundoffs r
           set deleted_at = now(), deleted_by = p_actor
         where r.id = any (v_locked)
           and r.id = any (p_delete_ids)
           and r.id <> v_keep
           and r.deleted_at is null
           and r.sa_id = k.sa_id
           and r.type = k.type
           and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
           and not exists (select 1 from public.sa_soundoffs kp, public.sa_soundoffs o
                    where kp.id = v_keep and o.sa_id = r.sa_id and o.deleted_at is null
                      and o.type = case r.type when 'start' then 'end' when 'end' then 'start' end
                      and o.submitted_at >= least(kp.submitted_at, r.submitted_at) and o.submitted_at <= greatest(kp.submitted_at, r.submitted_at))
        returning r.id
      )
      select 'sa'::text, u.id, v_keep from u;
  end loop;
end
$$;

CREATE OR REPLACE FUNCTION public.soundoff_delete_duplicate_copy(
  p_source text,
  p_id uuid,
  p_actor uuid
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
declare
  t record;
  v_n integer;
  v_locked uuid[];
  v_codes text[];
begin
  if p_actor is null then
    raise exception 'soundoff_delete_duplicate_copy: p_actor is required';
  end if;

  if p_source = 'guard' then
    select s.guard_id, s.type, s.shift,
           case when s.type = 'day_off' then null else s.detachment_id end as det_key,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
      into t
    from public.guard_soundoffs s where s.id = p_id and s.deleted_at is null;
    if not found then return 'not_found'; end if;

    select count(*), array_agg(l.id) into v_n, v_locked
    from (
      select r.id from public.guard_soundoffs r
      where r.guard_id = t.guard_id and r.type = t.type and r.shift is not distinct from t.shift
        and (case when r.type = 'day_off' then null else r.detachment_id end) is not distinct from t.det_key
        and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    -- The target itself may have been deleted while we waited for the lock.
    if v_locked is null or not (p_id = any (v_locked)) then return 'not_found'; end if;
    if v_n < 2 then return 'last_copy'; end if;

    update public.guard_soundoffs set deleted_at = now(), deleted_by = p_actor
    where id = p_id and deleted_at is null;
    return 'deleted';

  elsif p_source = 'sa' then
    select s.sa_id, s.type, s.shift,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
      into t
    from public.sa_soundoffs s where s.id = p_id and s.deleted_at is null;
    if not found then return 'not_found'; end if;

    -- The SA's lock BEFORE any row lock (the key submit_sa_payroll_dmc and the other SA writers take).
    perform pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || t.sa_id::text));

    select count(*), array_agg(l.id) into v_n, v_locked
    from (
      select r.id from public.sa_soundoffs r
      where r.sa_id = t.sa_id and r.type = t.type and r.shift is not distinct from t.shift
        and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    if v_locked is null or not (p_id = any (v_locked)) then return 'not_found'; end if;
    if v_n < 2 then return 'last_copy'; end if;

    -- Interchangeability under the lock (the group query above already guarantees SA / type / shift / PHT day; same-day is NOT "copy":
    -- Start 08:00, End 12:00, Start 16:00 are all legitimate). Deleting this row is safe only when SOME other row of the group stands in
    -- for it: no live row of the opposite pairing type lies between the two, instants INCLUDED (compared rows are of one type, so
    -- an inclusive bound never catches a compared row; an opposite-type row TIED with one of them is caught). Copies with nothing of the
    -- other type around them pass.
    if t.type in ('start', 'end') and not exists (
         select 1
         from public.sa_soundoffs me, public.sa_soundoffs c
         where me.id = p_id and c.id = any (v_locked) and c.id <> p_id
           and not exists (select 1 from public.sa_soundoffs o
                           where o.sa_id = t.sa_id and o.deleted_at is null
                             and o.type = case t.type when 'start' then 'end' else 'start' end
                             and o.submitted_at >= least(c.submitted_at, me.submitted_at)
                             and o.submitted_at <= greatest(c.submitted_at, me.submitted_at))) then
      raise exception 'sa_duplicate_not_interchangeable' using errcode = 'P0001';
    end if;

    -- Padded settled rule UNDER the lock: deleting a row of a settled period (or its pad zone) changes pay.
    v_codes := public.sa_correction_settled_periods(t.sa_id, array(select r.submitted_at from public.sa_soundoffs r where r.id = p_id));
    if v_codes is not null then
      raise exception 'sa_settled_window' using errcode = 'P0001', detail = array_to_string(v_codes, ',');
    end if;

    update public.sa_soundoffs set deleted_at = now(), deleted_by = p_actor
    where id = p_id and deleted_at is null;
    return 'deleted';
  end if;

  raise exception 'soundoff_delete_duplicate_copy: p_source must be guard or sa';
end
$$;

CREATE OR REPLACE FUNCTION public.soundoff_keep_earliest_delete_rest(
  p_source text,
  p_keep_id uuid,
  p_delete_ids uuid[],
  p_actor uuid
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
declare
  t record;
  v_earliest uuid;
  v_locked uuid[];
  v_edited uuid[];
  v_deleted uuid[];
  v_skipped uuid[] := '{}';
  v_del_ts timestamptz[];
  v_codes text[];
begin
  if p_actor is null then
    raise exception 'soundoff_keep_earliest_delete_rest: p_actor is required';
  end if;
  if p_source is distinct from 'guard' and p_source is distinct from 'sa' then
    raise exception 'soundoff_keep_earliest_delete_rest: p_source must be guard or sa';
  end if;

  if p_source = 'guard' then
    select s.guard_id, s.type, s.shift,
           case when s.type = 'day_off' then null else s.detachment_id end as det_key,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
      into t
    from public.guard_soundoffs s where s.id = p_keep_id and s.deleted_at is null;
    if not found then
      return jsonb_build_object('status', 'not_found');
    end if;

    -- Lock and measure in ONE statement: every figure describes the locked rows.
    select (array_agg(l.id order by l.submitted_at, l.id))[1],
           array_agg(l.id),
           coalesce(array_agg(l.id) filter (where l.last_edited_by is not null), '{}')
      into v_earliest, v_locked, v_edited
    from (
      select r.id, r.submitted_at, r.last_edited_by from public.guard_soundoffs r
      where r.guard_id = t.guard_id and r.type = t.type and r.shift is not distinct from t.shift
        and (case when r.type = 'day_off' then null else r.detachment_id end) is not distinct from t.det_key
        and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    -- The keeper itself may have been deleted while we waited for the lock.
    if v_locked is null or not (p_keep_id = any (v_locked)) then
      return jsonb_build_object('status', 'not_found');
    end if;
    if v_earliest <> p_keep_id then
      return jsonb_build_object('status', 'changed');
    end if;

    with u as (
      update public.guard_soundoffs r
         set deleted_at = now(), deleted_by = p_actor
       where r.id = any (v_locked)
         and r.id = any (coalesce(p_delete_ids, '{}'))
         and r.id <> p_keep_id
         and r.last_edited_by is null
         and r.deleted_at is null
      returning r.id
    )
    select coalesce(array_agg(u.id), '{}') into v_deleted from u;

  else
    select s.sa_id, s.type, s.shift,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
      into t
    from public.sa_soundoffs s where s.id = p_keep_id and s.deleted_at is null;
    if not found then
      return jsonb_build_object('status', 'not_found');
    end if;

    -- The SA's lock BEFORE any row lock. Every row this call can delete sits in the keeper's group, so it is one SA.
    perform pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || t.sa_id::text));

    select (array_agg(l.id order by l.submitted_at, l.id))[1],
           array_agg(l.id),
           coalesce(array_agg(l.id) filter (where l.last_edited_by is not null), '{}')
      into v_earliest, v_locked, v_edited
    from (
      select r.id, r.submitted_at, r.last_edited_by from public.sa_soundoffs r
      where r.sa_id = t.sa_id and r.type = t.type and r.shift is not distinct from t.shift
        and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    if v_locked is null or not (p_keep_id = any (v_locked)) then
      return jsonb_build_object('status', 'not_found');
    end if;
    if v_earliest <> p_keep_id then
      return jsonb_build_object('status', 'changed');
    end if;

    -- The rows that would go (locked now), exact copies of the keeper's group. Padded settled rule UNDER the lock: raise only when
    -- something would actually be deleted.
    -- A row that is NOT interchangeable with the keeper (a live opposite-type row lies between them, instants included: Start 08:00, End 12:00,
    -- Start 16:00) is a real second duty, not a copy: it is skipped and reported, never deleted.
    select coalesce(array_agg(r.id), '{}') into v_skipped
    from public.sa_soundoffs r
    where r.id = any (v_locked) and r.id = any (coalesce(p_delete_ids, '{}')) and r.id <> p_keep_id
      and r.last_edited_by is null and r.deleted_at is null
      and r.sa_id = t.sa_id and r.type = t.type and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
      and exists (select 1 from public.sa_soundoffs kp, public.sa_soundoffs o
                  where kp.id = p_keep_id and o.sa_id = r.sa_id and o.deleted_at is null
                    and o.type = case r.type when 'start' then 'end' when 'end' then 'start' end
                    and o.submitted_at >= least(kp.submitted_at, r.submitted_at) and o.submitted_at <= greatest(kp.submitted_at, r.submitted_at));
    select coalesce(array_agg(r.submitted_at), '{}') into v_del_ts
    from public.sa_soundoffs r
    where r.id = any (v_locked) and r.id = any (coalesce(p_delete_ids, '{}')) and r.id <> p_keep_id
      and r.last_edited_by is null and r.deleted_at is null
      and r.sa_id = t.sa_id and r.type = t.type and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
      and not (r.id = any (v_skipped));
    if cardinality(v_del_ts) > 0 then
      v_codes := public.sa_correction_settled_periods(t.sa_id, v_del_ts);
      if v_codes is not null then
        raise exception 'sa_settled_window' using errcode = 'P0001', detail = array_to_string(v_codes, ',');
      end if;
    end if;

    with u as (
      update public.sa_soundoffs r
         set deleted_at = now(), deleted_by = p_actor
       where r.id = any (v_locked)
         and r.id = any (coalesce(p_delete_ids, '{}'))
         and r.id <> p_keep_id
         and r.last_edited_by is null
         and r.deleted_at is null
         and r.sa_id = t.sa_id
         and r.type = t.type
         and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
         and not (r.id = any (v_skipped))
      returning r.id
    )
    select coalesce(array_agg(u.id), '{}') into v_deleted from u;
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'kept_id', p_keep_id,
    'deleted_ids', to_jsonb(v_deleted),
    'skipped_edited_ids', to_jsonb(array(
      select e from unnest(v_edited) e where e = any (coalesce(p_delete_ids, '{}')) and e <> p_keep_id
    )),
    'skipped_not_interchangeable_ids', to_jsonb(v_skipped)
  );
end
$$;

-- ======================================================================================================================
-- Postcondition for the locked writes (house pattern: accumulate, raise once). Reads the catalog, not the repo.
-- ======================================================================================================================
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_sigs   text[] := ARRAY[
    'public.sa_soundoff_edit_version(public.sa_soundoffs)',
    'public.sa_soundoff_write_actor(uuid, uuid)',
    'public.edit_sa_soundoff_guarded(uuid, uuid, text, text, timestamptz[], text, text, text, text[])',
    'public.retag_sa_soundoff_pair_guarded(uuid, uuid, uuid, text, timestamptz[])',
    'public.trash_own_sa_soundoffs_guarded(uuid, uuid, uuid[], text, timestamptz[])',
    'public.soundoff_delete_quick_repeats(uuid[], uuid, integer)',
    'public.soundoff_delete_duplicate_copy(text, uuid, uuid)',
    'public.soundoff_keep_earliest_delete_rest(text, uuid, uuid[], uuid)'];
  v_sig    text;
  v_oid    oid;
  v_src    text;
  v_adv    int;
  v_lock   int;
BEGIN
  FOREACH v_sig IN ARRAY v_sigs LOOP
    v_oid := to_regprocedure(v_sig);
    IF v_oid IS NULL THEN
      problems := problems || format('%s does not exist', v_sig);
      CONTINUE;
    END IF;
    IF (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = v_oid) THEN
      problems := problems || format('%s is SECURITY DEFINER', v_sig);
    END IF;
    IF NOT coalesce((SELECT p.proconfig @> ARRAY['search_path=public, pg_temp'] FROM pg_proc p WHERE p.oid = v_oid), false) THEN
      problems := problems || format('%s does not pin search_path', v_sig);
    END IF;
    IF NOT has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
      problems := problems || format('service_role cannot EXECUTE %s', v_sig);
    END IF;
    IF has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN
      problems := problems || format('authenticated can EXECUTE %s', v_sig);
    END IF;
    IF has_function_privilege('anon', v_oid, 'EXECUTE') THEN
      problems := problems || format('anon can EXECUTE %s', v_sig);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                WHERE p.oid = v_oid AND a.grantee = 0 AND a.privilege_type = 'EXECUTE') THEN
      problems := problems || format('PUBLIC can EXECUTE %s', v_sig);
    END IF;
  END LOOP;

  -- the duplicate-page functions keep their return types (the app and the old app read them)
  IF coalesce(pg_get_function_result('public.soundoff_delete_duplicate_copy(text, uuid, uuid)'::regprocedure), '') <> 'text' THEN
    problems := problems || 'soundoff_delete_duplicate_copy no longer returns text'::text;
  END IF;
  IF coalesce(pg_get_function_result('public.soundoff_keep_earliest_delete_rest(text, uuid, uuid[], uuid)'::regprocedure), '') <> 'jsonb' THEN
    problems := problems || 'soundoff_keep_earliest_delete_rest no longer returns jsonb'::text;
  END IF;
  IF coalesce(pg_get_function_result('public.soundoff_delete_quick_repeats(uuid[], uuid, integer)'::regprocedure), '') <> 'TABLE(source text, deleted_id uuid, kept_id uuid)' THEN
    problems := problems || 'soundoff_delete_quick_repeats no longer returns TABLE(source text, deleted_id uuid, kept_id uuid)'::text;
  END IF;

  -- the load-bearing calls are in the bodies: the per-SA advisory lock in every locked writer; the under-lock settled rule
  FOREACH v_sig IN ARRAY v_sigs LOOP
    v_oid := to_regprocedure(v_sig);
    CONTINUE WHEN v_oid IS NULL OR v_sig ~ 'edit_version|write_actor';
    SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_oid;
    IF v_src NOT LIKE '%pg_advisory_xact_lock(hashtext(''sa_payroll_sa:''%' THEN
      problems := problems || format('%s does not take the per-SA advisory lock', v_sig);
    END IF;
    IF v_src NOT LIKE '%sa_correction_settled_periods%' AND v_src NOT LIKE '%sa_manila_period_settled%' THEN
      problems := problems || format('%s has no settled check', v_sig);
    END IF;
  END LOOP;
  FOREACH v_sig IN ARRAY ARRAY[
    'public.edit_sa_soundoff_guarded(uuid, uuid, text, text, timestamptz[], text, text, text, text[])',
    'public.retag_sa_soundoff_pair_guarded(uuid, uuid, uuid, text, timestamptz[])'] LOOP
    IF to_regprocedure(v_sig) IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure(v_sig)
                                                         AND prosrc LIKE '%pg_advisory_xact_lock_shared(hashtext(''option_list''))%') THEN
      problems := problems || format('%s does not take the shared option_list lock', v_sig);
    END IF;
  END LOOP;
  IF to_regprocedure('public.edit_sa_soundoff_guarded(uuid, uuid, text, text, timestamptz[], text, text, text, text[])') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.edit_sa_soundoff_guarded(uuid, uuid, text, text, timestamptz[], text, text, text, text[])'::regprocedure
                     AND prosrc LIKE '%sa_soundoff_edit_version%' AND prosrc LIKE '%sa_soundoff_fingerprint%') THEN
    problems := problems || 'edit_sa_soundoff_guarded does not check the version and the fingerprint'::text;
  END IF;
  IF to_regprocedure('public.trash_own_sa_soundoffs_guarded(uuid, uuid, uuid[], text, timestamptz[])') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.trash_own_sa_soundoffs_guarded(uuid, uuid, uuid[], text, timestamptz[])'::regprocedure
                     AND prosrc LIKE '%sa_soundoff_fingerprint%') THEN
    problems := problems || 'trash_own_sa_soundoffs_guarded does not check the fingerprint'::text;
  END IF;
  -- quick repeats: the first per-SA advisory lock comes BEFORE the first row lock of either table [F8]
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = to_regprocedure('public.soundoff_delete_quick_repeats(uuid[], uuid, integer)');
  IF v_src IS NOT NULL THEN
    v_adv := position('pg_advisory_xact_lock' IN v_src);
    v_lock := position('for update' IN lower(v_src));
    IF v_adv = 0 OR v_lock = 0 OR v_adv > v_lock THEN
      problems := problems || 'soundoff_delete_quick_repeats does not take the per-SA locks before its first row lock'::text;
    END IF;
  END IF;
  FOREACH v_sig IN ARRAY ARRAY['public.soundoff_delete_duplicate_copy(text, uuid, uuid)', 'public.soundoff_keep_earliest_delete_rest(text, uuid, uuid[], uuid)'] LOOP
    IF to_regprocedure(v_sig) IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure(v_sig) AND prosrc LIKE '%sa_settled_window%') THEN
      problems := problems || format('%s does not raise sa_settled_window', v_sig);
    END IF;
  END LOOP;
  -- the interchangeability test (no live opposite-type row between the deleted and the kept copy) and the paired-Start settled check
  IF to_regprocedure('public.soundoff_delete_duplicate_copy(text, uuid, uuid)') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.soundoff_delete_duplicate_copy(text, uuid, uuid)'::regprocedure AND prosrc LIKE '%sa_duplicate_not_interchangeable%') THEN
    problems := problems || 'soundoff_delete_duplicate_copy does not refuse a non-interchangeable copy'::text;
  END IF;
  IF to_regprocedure('public.soundoff_keep_earliest_delete_rest(text, uuid, uuid[], uuid)') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.soundoff_keep_earliest_delete_rest(text, uuid, uuid[], uuid)'::regprocedure AND prosrc LIKE '%skipped_not_interchangeable_ids%') THEN
    problems := problems || 'soundoff_keep_earliest_delete_rest does not skip a non-interchangeable copy'::text;
  END IF;
  IF to_regprocedure('public.trash_own_sa_soundoffs_guarded(uuid, uuid, uuid[], text, timestamptz[])') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.trash_own_sa_soundoffs_guarded(uuid, uuid, uuid[], text, timestamptz[])'::regprocedure AND prosrc LIKE '%sa_engine_open_start_at%') THEN
    problems := problems || 'trash_own_sa_soundoffs_guarded does not check the paired Start of a trashed End'::text;
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_soundoff_locked_writes postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $post$;
-- END LOCKED WRITES
