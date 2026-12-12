-- pipeline: apply-after-deploy
-- supabase/migrations/20270124110100_own_soundoff_filing_time.sql
--
-- EW #3224: an OWN sound-off (a guard's own, or an SA's own SA sound-off) takes the server's time. A signed-in guard / SA who calls the API directly, not through the
-- app, could file their own Start or End with any time (a Start three hours early pads DTR hours; for an SA it pads SA payroll). After this file the database only
-- accepts an own filing whose time is "now" (within one minute of the database clock, both bounds inclusive); the app already stamps the time itself
-- (submitGuardSoundoff sends the Node clock, createSASoundoff sends none), so normal use does not change.
--
-- WHO IS CHECKED.
--   guard_soundoffs: a session JWT caller (auth.uid() not null, role not service_role) who is NOT in the admin tier AND whose row is NOT a staff filing on behalf, as
--     DERIVED by guard_soundoffs_derive_filed_on_behalf_trg (a plain guard sending filed_on_behalf = true is re-derived to false, so it cannot escape). Exempt, keeping
--     explicit times: staff on behalf (derived true), the admin tier, the service role (every createAdminClient RPC), no JWT (cron, migrations). An SA / supervisor
--     filing for a guard record THEY own is derived own, so it is checked (owner decision D2, 2026-12-07: no non-admin self-backfill).
--   sa_soundoffs: the existing gate of enforce_sa_soundoff_provenance (JWT claim role = 'authenticated'), INSERT branch. No admin exemption: an own SA sound-off never
--     carries an explicit time from any session path, and only the payroll correction RPCs (service role) may move a sound-off's time.
-- WHAT IS REFUSED. now() - 60 s <= submitted_at <= now() + 60 s is the only accepted time (NULL refused too: the column default fills an omitted value, so NULL only
--   arrives explicitly, and a plain comparison on NULL would fall through to the column's 23502). Refused, not clamped: submitGuardSoundoff stamps the Node clock right
--   before the insert, and a clamp would silently move a late-23:59 stamp to the next Manila date. SQLSTATE 42501, message soundoff_filing_time_refused (guard) /
--   a fixed sentence (SA). now() is the transaction start; the stamp precedes it by the network latency plus any pool wait, so the minute is generous.
--   A second rule in the same guard trigger (S6, checked first): a checked OWN filing that carries edit_reason_code is refused (42501, soundoff_self_backfill_refused).
--   edit_reason_code is the staff-backfill marker (createGuardSoundoffAsSA); inside the minute it would still let a non-admin SA land a second live Start through the API
--   (guard_soundoffs_open_start_check exempts a reason-coded staff-owned Start). Own filings are never backfills. The marker check runs first so the app's own-record
--   Backfill (a past noon + a reason code) gets the backfill sentence.
-- TRIGGER ORDER. guard_soundoffs_filing_time_trg (BEFORE INSERT, row) sorts after guard_soundoffs_derive_filed_on_behalf_trg (d < f: it sees the derived marker) and
--   before guard_soundoffs_hours_bound_trg and guard_soundoffs_open_start_trg. It only refuses. UPDATE needs no rule: guard_soundoffs has no session UPDATE / DELETE
--   policy (20261223100100) and every SQL writer of it is not executable by authenticated; sa_soundoffs: the provenance guard already refuses a time change on UPDATE.
--
-- LOCKS. The guard trigger is installed with CREATE OR REPLACE TRIGGER inside ONE DO block that sets lock_timeout 3s first (precedent: 20261014140200_sa_soundoff_insert_lock.sql):
--   no DROP, so never ACCESS EXCLUSIVE on the hot table; a timeout applies nothing (re-apply in a quiet minute; every statement is idempotent). The SA trigger is unchanged:
--   only its function body is replaced (CREATE OR REPLACE FUNCTION: no table lock).
-- APPLY AFTER THE DEPLOY: before the mapper of the new refusal (lib/soundoff/own-site-scope.ts + submitGuardSoundoff) is live, the old action returns a bare error that the offline
--   queue treats as permanent. Section 0 refuses over any other enforce_sa_soundoff_provenance body ("nothing changed"). Read-only on production:
--     select md5(prosrc) from pg_proc where oid = 'public.enforce_sa_soundoff_provenance()'::regprocedure;   -- b6b8c7fd3a04c1211ff9108af0016f35 (20261010100000) or b5198d3014706aa761c25da478cedf63
--
-- ROLLBACK (one transaction):
--   do $rb$ begin execute 'drop trigger if exists guard_soundoffs_filing_time_trg on public.guard_soundoffs'; end $rb$;
--   drop function if exists public.guard_soundoffs_filing_time();
--   then re-run the CREATE OR REPLACE FUNCTION public.enforce_sa_soundoff_provenance() of 20261010100000_sa_soundoff_corrections_schema.sql verbatim (md5 b6b8c7fd3a04c1211ff9108af0016f35):
--   it keeps the correction-id and owner protections and drops only the time window.
--
-- replay-ok: the guard reads only objects earlier migrations created.

-- 0. Guard (the apply runs after the deploy with no click): only the body this file was written against, or its own result.
do $pre$
declare
  v_md5 text;
begin
  select md5(p.prosrc) into v_md5 from pg_proc p where p.oid = to_regprocedure('public.enforce_sa_soundoff_provenance()');
  if v_md5 is distinct from 'b6b8c7fd3a04c1211ff9108af0016f35' and v_md5 is distinct from 'b5198d3014706aa761c25da478cedf63' then
    raise exception 'own_soundoff_filing_time: enforce_sa_soundoff_provenance is missing or not the body this migration was written against (md5 %); nothing changed', v_md5;
  end if;
  if to_regprocedure('public.is_admin_tier()') is null
     or not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_soundoffs'::regclass and t.tgname = 'guard_soundoffs_derive_filed_on_behalf_trg' and not t.tgisinternal
                      and t.tgenabled in ('O', 'A') and t.tgfoid = to_regprocedure('public.guard_soundoffs_derive_filed_on_behalf()')
                      and (t.tgtype & 1) = 1 and (t.tgtype & 2) = 2 and (t.tgtype & 4) = 4 and t.tgqual is null)
     or not exists (select 1 from pg_trigger t where t.tgrelid = 'public.sa_soundoffs'::regclass and t.tgname = 'trg_sa_soundoffs_provenance_guard' and not t.tgisinternal) then
    raise exception 'own_soundoff_filing_time: is_admin_tier, the provenance trigger of sa_soundoffs, or the derive trigger of guard_soundoffs (enabled, BEFORE INSERT row, no WHEN clause, on guard_soundoffs_derive_filed_on_behalf) is missing; nothing changed';
  end if;
end
$pre$;

-- 1. guard_soundoffs: an own filing takes the server's time.
create or replace function public.guard_soundoffs_filing_time()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
begin
  if auth.uid() is null or coalesce(auth.role(), '') = 'service_role' then
    return new;
  end if;
  if (select public.is_admin_tier()) then
    return new;
  end if;
  -- a staff filing on behalf, as derived by guard_soundoffs_derive_filed_on_behalf_trg (fires before this trigger)
  if new.filed_on_behalf then
    return new;
  end if;
  -- own filings are never backfills: checked FIRST, so the own-record Backfill (past noon + a reason code) gets this answer, not the time one
  if new.edit_reason_code is not null then
    raise exception using errcode = '42501', message = 'soundoff_self_backfill_refused';
  end if;
  if new.submitted_at is null
     or new.submitted_at < now() - interval '60 seconds'
     or new.submitted_at > now() + interval '60 seconds' then
    raise exception using errcode = '42501', message = 'soundoff_filing_time_refused';
  end if;
  return new;
end;
$fn$;
revoke execute on function public.guard_soundoffs_filing_time() from public, anon, authenticated;

do $trg$
begin
  perform set_config('lock_timeout', '3s', true);
  create or replace trigger guard_soundoffs_filing_time_trg
    before insert on public.guard_soundoffs
    for each row execute function public.guard_soundoffs_filing_time();
end
$trg$;

-- 2. sa_soundoffs: the provenance guard (body of 20261010100000) plus the time window on an authenticated INSERT, AFTER the correction-id refusal. The trigger is unchanged.
CREATE OR REPLACE FUNCTION public.enforce_sa_soundoff_provenance()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
BEGIN
  -- Keys on the JWT role claim, NOT current_user (a SECURITY INVOKER trigger sees the caller's role, but a claim
  -- is what the API stamps on every session request). An ABSENT claim (cron, migrations, psql) and service_role
  -- (the correction RPCs, after their own gates) pass ON PURPOSE: those are the only writers allowed to move a
  -- sound-off's time or owner. An RI cascade keeps the CALLER's claim: an authenticated employee hard-delete still
  -- succeeds only because that cascade deletes the SA's sound-offs before the corrections' SET NULL reaches them
  -- (pinned by a schema arm; a direct authenticated `created_by_correction_id = NULL` update is refused).
  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.created_by_correction_id IS NOT NULL THEN
      RAISE EXCEPTION 'created_by_correction_id is set by payroll corrections only.' USING ERRCODE = '42501';
    END IF;
    -- #3224: an own filing takes the server's time (now() +/- 60 s, both bounds inclusive; NULL refused, never the column's 23502).
    IF NEW.submitted_at IS NULL
       OR NEW.submitted_at < now() - interval '60 seconds'
       OR NEW.submitted_at > now() + interval '60 seconds' THEN
      RAISE EXCEPTION 'A sound-off''s time is set when it is filed; only a payroll correction can change it.' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
  OR NEW.sa_id        IS DISTINCT FROM OLD.sa_id
  OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by
  OR NEW.created_by_correction_id IS DISTINCT FROM OLD.created_by_correction_id THEN
    RAISE EXCEPTION 'A sound-off''s time and owner can only be changed through a payroll correction.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.enforce_sa_soundoff_provenance() FROM PUBLIC, anon, authenticated;

-- 3. Postconditions.
do $post$
declare
  v_problems text[] := '{}';
  v_src text; v_cfg text[]; v_def boolean;
begin
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_soundoffs'::regclass and t.tgname = 'guard_soundoffs_filing_time_trg' and t.tgenabled = 'O' and not t.tgisinternal
                   and (t.tgtype & 1) = 1 and (t.tgtype & 2) = 2 and (t.tgtype & 4) = 4)
     or 'guard_soundoffs_filing_time_trg' < 'guard_soundoffs_derive_filed_on_behalf_trg' then
    v_problems := array_append(v_problems, 'guard_soundoffs_filing_time_trg is missing, disabled, not a BEFORE INSERT row trigger, or sorts before the filed_on_behalf derivation');
  end if;
  -- the exemption of guard_soundoffs_filing_time trusts new.filed_on_behalf only while this trigger re-derives it
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_soundoffs'::regclass and t.tgname = 'guard_soundoffs_derive_filed_on_behalf_trg' and not t.tgisinternal
                   and t.tgenabled in ('O', 'A') and t.tgfoid = to_regprocedure('public.guard_soundoffs_derive_filed_on_behalf()')
                   and (t.tgtype & 1) = 1 and (t.tgtype & 2) = 2 and (t.tgtype & 4) = 4 and t.tgqual is null) then
    v_problems := array_append(v_problems, 'guard_soundoffs_derive_filed_on_behalf_trg is missing, disabled, re-bound, or not an unconditional BEFORE INSERT row trigger');
  end if;
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.guard_soundoffs_filing_time()'::regprocedure;
  if v_def is not true or v_cfg is distinct from array['search_path=""'] then
    v_problems := array_append(v_problems, format('guard_soundoffs_filing_time is not SECURITY DEFINER with search_path "" (%s)', v_cfg));
  end if;
  if strpos(v_src, 'soundoff_filing_time_refused') = 0 or strpos(v_src, 'soundoff_self_backfill_refused') = 0
     or strpos(v_src, 'soundoff_self_backfill_refused') > strpos(v_src, 'soundoff_filing_time_refused') then
    v_problems := array_append(v_problems, 'guard_soundoffs_filing_time lost a refusal or checks the time before the backfill marker');
  end if;
  if has_function_privilege('authenticated', 'public.guard_soundoffs_filing_time()', 'EXECUTE')
     or has_function_privilege('anon', 'public.guard_soundoffs_filing_time()', 'EXECUTE')
     or has_function_privilege('public', 'public.guard_soundoffs_filing_time()', 'EXECUTE') then
    v_problems := array_append(v_problems, 'guard_soundoffs_filing_time is executable by a session role or PUBLIC');
  end if;
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.enforce_sa_soundoff_provenance()'::regprocedure;
  if v_def is not false or v_cfg is distinct from array['search_path=public'] then
    v_problems := array_append(v_problems, format('enforce_sa_soundoff_provenance is no longer SECURITY INVOKER with search_path=public (%s)', v_cfg));
  end if;
  if strpos(v_src, '60 seconds') = 0 or strpos(v_src, 'created_by_correction_id is set by payroll corrections only.') = 0
     or strpos(v_src, 'created_by_correction_id is set by payroll corrections only.') > strpos(v_src, '60 seconds') then
    v_problems := array_append(v_problems, 'enforce_sa_soundoff_provenance lacks the time window or checks it before the correction-id refusal');
  end if;
  if has_function_privilege('authenticated', 'public.enforce_sa_soundoff_provenance()', 'EXECUTE')
     or has_function_privilege('anon', 'public.enforce_sa_soundoff_provenance()', 'EXECUTE')
     or has_function_privilege('public', 'public.enforce_sa_soundoff_provenance()', 'EXECUTE') then
    v_problems := array_append(v_problems, 'enforce_sa_soundoff_provenance is executable by a session role or PUBLIC');
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.sa_soundoffs'::regclass and t.tgname = 'trg_sa_soundoffs_provenance_guard' and t.tgenabled = 'O' and not t.tgisinternal) then
    v_problems := array_append(v_problems, 'trg_sa_soundoffs_provenance_guard is missing or disabled');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'own_soundoff_filing_time postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
