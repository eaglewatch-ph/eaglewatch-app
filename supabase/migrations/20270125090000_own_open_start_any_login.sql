-- supabase/migrations/20270125090000_own_open_start_any_login.sql
-- EW #3240 + #3241 + #3252: one open shift per guard across EVERY login of the guard, and an own End lands only on a live open Start. UNMARKED (no apply-after-deploy line) and applied to
-- production BEFORE the merge, on the owner's one-click go: the new app code calls my_open_start from its very first request (readOpenStart, the End form page), so the function must exist before that
-- code is live; the post-merge auto-apply then finds the file already live and skips it. The reverse order (new code, old database) is therefore never run on purpose.
-- OLD CODE ON THE NEW DATABASE lasts for HOURS (review, CI and the owner's merge sit between the apply and the deploy), not minutes, and fails safe: an own Start refused by the new rule answers EWS02, which the
-- old code already maps to its busy / open-session answer; the old code's End checks (readOpenStart + recheckBeforeRepeat) already require an open Start, so no_open_start only meets it in the same race
-- the new code covers. The old code does NOT show an unknown EWS03 as generic retry text: it falls through to `return { error: insertErr.message }`, so the raw constant message reaches the guard
-- (harmless, data-free, but unfriendly). The old code sends no x-ew-expected-start header, so open_start_changed never fires for it. It can meet: no_open_start (the race above), end_not_after_start (its
-- End stamped at or before the open Start, e.g. a queued Start + End pair replayed out of order), later_start_by_staff (staff filed a Start for the guard after the guard's own open Start). No app shim.
-- PROBLEM 1 (#3240). guard_soundoffs_open_start_check() (20270123100100 section 2) judged a guard's own Start against Starts with submitted_by = the caller only. caller_owns_employee() admits the
--   primary login AND every employees.linked_user_ids login, so login B could open a second Start while login A's was open (live 2026-12-08: 90 employees have linked logins, 20 file own Starts from two or
--   more of them, and one overlapping cross-login Start pair already exists). The app is blind to it too: readOpenStart reads under RLS, where a plain guard sees only the rows they filed.
-- PROBLEM 2 (#3241). An End's open-Start check (the app's readOpenStart / recheckBeforeRepeat) and its insert are separate requests. The trigger returned early for an End, so a staff trash of that Start
--   (trash_guard_soundoff_locked, which takes the SAME per-guard advisory lock) committed between the read and the insert let the End land with no live Start, and the extension / undertime report anchored
--   to the cached, trashed Start.
-- PROBLEM 3 (#3252). The Start rule closed the open Start with any live End dated up to now(), including an End dated AFTER the incoming Start's own time: a Start filed at 08:00 landed over a Start whose
--   only End was dated 08:01.
--
-- WHAT. 1. public.guard_soundoffs__own_open_start(p_guard, p_at): the ONE rule, SECURITY DEFINER, no session EXECUTE. The latest live Start of p_guard that was NOT filed on behalf (filed_on_behalf is the
--   marker guard_soundoffs_derive_filed_on_behalf_trg derives: a Start of any owner login of the guard is "own"; a Start staff filed for the guard still does not count, rule unchanged and pinned by the
--   pgTAP "filed on their behalf by staff" allow) AND, for rows from before the marker existed (submitted_at < 2026-11-16 18:36:57+00, the production apply stamp of 20261207100001_own_site_write_scope.sql, which added
--   filed_on_behalf and its derive trigger; guard_soundoffs has no created_at), whose submitted_by is one of the guard's CURRENT own logins (employees.user_id or employees.linked_user_ids): such rows carry the
--   column default false, so a legacy staff-filed Start would otherwise pass as the guard's own. From the cutoff on the marker is DERIVED FOR EVERY WRITER (section 1a: a Start with no session, by the service role or by an admin-tier session, whose submitter is not one of the guard's own logins,
--   is stored filed_on_behalf = true; the window since the cutoff was checked empty at apply, section 0), so the marker is trusted again there (a login unlinked later still counts, whatever its role: it was derived own at filing; a NULL submitter never does); ordered submitted_at desc, id desc; it is OPEN when no live End (filed by ANYONE, R3-B3 kept) has submitted_at > that Start's and <= p_at. Returns
--   id, submitted_at, shift, detachment_id.
--   2. public.my_open_start(p_guard): what the app's readOpenStart calls: the helper's row with p_at = now(), only when the caller is an active user AND owns p_guard (caller_owns_employee: user_id or
--   linked_user_ids), else no row: no other guard's shift leaks through a definer read. EXECUTE to authenticated only.
--   3. guard_soundoffs_open_start_check() is replaced. Scope gates unchanged and in the same order (on-behalf / deleted skip, the staff-backfill marker exemption, the auth / service-role / submitted_by /
--   caller_owns gate, the replay pass-through). Start branch: the helper with p_at = least(now(), new.submitted_at) (#3252: an End dated after the incoming Start no longer closes the earlier Start for
--   it) -> EWS02 open_start_exists as before, now across every login (#3240). New End branch (#3241): under the guard lock the helper must return an open Start, else SQLSTATE EWS03 /
--   message no_open_start. The helper is asked with p_at = 'infinity': an End already recorded counts as closing the Start whatever its stamp (a filing time may be up to 60 s ahead of now(), so
--   two logins of one guard could otherwise both close the same Start). Then, in order: when the request carries the header x-ew-expected-start (read from request.headers, the pattern of 20270121103700)
--   and it is not that Start's id (a value that is not a uuid too: compared as text, never cast), EWS03 / open_start_changed; the End must be stamped strictly AFTER that Start, else EWS03 /
--   end_not_after_start (the DTR pairs an End only with an earlier Start, so an End at or before it would land and leave the shift open); and the End must close the Start the DTR will pair it with:
--   soundoff_work_date pairs an End with the latest live unclosed Start before it, whoever filed it, so a live Start of the guard of ANY filer (staff on behalf included) stamped at or after the own
--   open Start and before the End refuses it with EWS03 / later_start_by_staff (a staff on-behalf Start still does not count as the guard's own open shift; staff fix the shift first). No header
--   (a direct caller, an older app) still needs an open Start. Other types return as before.
-- NOT CHANGED: the trigger guard_soundoffs_open_start_trg (the function body is replaced in place, so the trigger is not re-created), the grants of the trigger function (none for a session role), the
--   staff on-behalf / backfill / service-role / replay exemptions, the filing-time and hours-bound rules, the End's own period rules (app-side).
--
-- LOCK ORDER: runs under the per-guard advisory lock a0_guard_soundoff_lock_trg took (hashtextextended('guard_soundoff_guard:' || guard)). trash_guard_soundoff_locked takes the SAME lock before judging, so a
--   trash is serialized with the End check: either the trash commits first (the End sees no live Start: EWS03) or the End commits first (the trash then sees the End). The check adds reads and no lock.
--
-- 1a. guard_soundoffs_derive_filed_on_behalf() is replaced: the body of 20261219100000 section 3 with ONE change on its early-return path (no session / service role / admin-tier session): a row whose
--   submitted_by is set and is NOT one of new.guard_id's own logins (employees.user_id or linked_user_ids) is stored filed_on_behalf = true; an explicit true stays true; an own-login submitter keeps the value as sent. The trigger
--   (BEFORE INSERT OR UPDATE OF guard_id, submitted_by, filed_on_behalf) is not re-created. Grants unchanged (SECURITY DEFINER, search_path '', no session EXECUTE).
--
-- APPLY (the guard in section 0 refuses over any other body, "nothing changed"; read-only on production: supabase db query --read-only --remote=<ref>):
--   select md5(p.prosrc) from pg_proc p where p.oid = 'public.guard_soundoffs_open_start_check()'::regprocedure;   -- 57fcaf391e9b434a4622e8c49e8e7582 (20270123100100 section 2; verified on production 2026-12-08)
--   select md5(p.prosrc) from pg_proc p where p.oid = 'public.guard_soundoffs_derive_filed_on_behalf()'::regprocedure;   -- 9c839e07da081acf301215e2e92523f7 (20261219100000 section 3; verified on production 2026-12-08)
--   and 0 Starts since the cutoff, trashed ones included, with filed_on_behalf false and a NULL / non-own submitter (0 of 4569 LIVE ones on production 2026-12-08), the check section 0 repeats under a table lock.
--
-- ROLLBACK (one transaction): re-run section 2 of 20270123100100_dtr_resolve_period_open_start_db.sql verbatim (the CREATE OR REPLACE of guard_soundoffs_open_start_check() and its REVOKE; md5
--   57fcaf391e9b434a4622e8c49e8e7582), the CREATE OR REPLACE of guard_soundoffs_derive_filed_on_behalf() of 20261219100000 section 3 verbatim (md5 9c839e07da081acf301215e2e92523f7), then   drop function if exists public.my_open_start(uuid);  drop function if exists public.guard_soundoffs__own_open_start(uuid, timestamptz);
--
-- replay-ok: the guard reads only objects earlier migrations created.

set local lock_timeout = '5s';

-- 0. Guard: only the body this file was written against (the live and replayed body of 20270123100100 section 2); its own result is refused too, so a re-apply changes nothing it did not mean to.
do $pre$
declare
  v_md5 text;
  v_n bigint;
begin
  select md5(p.prosrc) into v_md5 from pg_proc p where p.oid = to_regprocedure('public.guard_soundoffs_derive_filed_on_behalf()');
  if v_md5 is distinct from '9c839e07da081acf301215e2e92523f7' then
    raise exception 'own_open_start_any_login: guard_soundoffs_derive_filed_on_behalf is missing or not the body this migration was written against (md5 %); nothing changed', v_md5;
  end if;
  -- the helper trusts the marker from the cutoff on: refuse if a Start in that window is unmarked yet not from one of the guard's own logins (a NULL submitter included). Trashed Starts count too: restore_guard_soundoff_locked clears deleted_at without firing the derive trigger, so a trashed one would come back as the guard's own open Start.
  -- The table lock first (lock_timeout above bounds it): it excludes concurrent writers, so a service-role Start inserted under the old derive body and still uncommitted cannot slip past the count and keep the old default false marker.
  lock table public.guard_soundoffs in share row exclusive mode;
  select count(*) into v_n
    from public.guard_soundoffs s
   where s.type = 'start' and s.submitted_at >= timestamptz '2026-11-16 18:36:57+00' and not s.filed_on_behalf
     and (s.submitted_by is null
          or not exists (select 1 from public.employees emp
                          where emp.id = s.guard_id and (s.submitted_by = emp.user_id or s.submitted_by = any (emp.linked_user_ids))));
  if v_n > 0 then
    raise exception 'own_open_start_any_login: % Start(s) (trashed included) since the cutoff have filed_on_behalf false and a NULL or non-own submitter; nothing changed', v_n;
  end if;
  select md5(p.prosrc) into v_md5 from pg_proc p where p.oid = to_regprocedure('public.guard_soundoffs_open_start_check()');
  if v_md5 is distinct from '57fcaf391e9b434a4622e8c49e8e7582' then
    raise exception 'own_open_start_any_login: guard_soundoffs_open_start_check is missing or not the body this migration was written against (md5 %); nothing changed', v_md5;
  end if;
  if to_regprocedure('public.caller_owns_employee(uuid)') is null
     or to_regprocedure('public.is_active_user()') is null
     or to_regprocedure('public.guard_soundoffs_lock_guard()') is null
     or to_regprocedure('public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)') is null
     or not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_soundoffs'::regclass and t.tgname = 'guard_soundoffs_open_start_trg' and not t.tgisinternal) then
    raise exception 'own_open_start_any_login: caller_owns_employee, is_active_user, guard_soundoffs_lock_guard, trash_guard_soundoff_locked or the open-Start trigger of guard_soundoffs is missing; nothing changed';
  end if;
end
$pre$;

-- 1a. The marker for every writer: the body of 20261219100000 section 3, with one change on the early-return path.
create or replace function public.guard_soundoffs_derive_filed_on_behalf()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_uid   uuid := auth.uid();
  v_staff boolean;
  v_own   boolean;
begin
  if v_uid is null or coalesce(auth.role(), '') = 'service_role' or coalesce((select public.is_admin_tier()), false) then
    -- no session / service role / admin tier keeps the value as sent for an own-login submitter; any other submitter is not the guard, so the row is filed on behalf
    if new.submitted_by is not null and not new.filed_on_behalf
       and not exists (select 1 from public.employees e
                        where e.id = new.guard_id
                          and (e.user_id = new.submitted_by or new.submitted_by = any (e.linked_user_ids))) then
      new.filed_on_behalf := true;
    end if;
    return new;
  end if;
  if tg_op = 'UPDATE' and new.guard_id is not distinct from old.guard_id and new.submitted_by is not distinct from old.submitted_by then
    return new;
  end if;

  select exists (select 1 from public.profiles p
                  where p.id = v_uid and p.status = 'active'
                    and coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[])
    into v_staff;
  select exists (select 1 from public.employees e
                  where e.id = new.guard_id
                    and (e.user_id = v_uid or v_uid = any (e.linked_user_ids)))
    into v_own;
  new.filed_on_behalf := v_staff and not v_own;

  -- Rev 3 #1: a plain guard may not re-point its report to a guard it does not own (v_own is the caller_owns_employee predicate on the NEW guard).
  if tg_op = 'UPDATE' and new.guard_id is distinct from old.guard_id and not new.filed_on_behalf and not v_own then
    raise exception using errcode = '42501', message = 'soundoff_guard_change_refused';
  end if;
  return new;
end;
$fn$;
revoke execute on function public.guard_soundoffs_derive_filed_on_behalf() from public, anon, authenticated;

-- active-gate-ok: guard_soundoffs__own_open_start — not a caller gate: an explicit-guard helper with no session EXECUTE; the role test only classifies who filed an existing Start, and a deactivated guard-only login's Start still counts
-- 1. The one rule: the open own Start of a guard as of p_at. No session role may run it (it takes any guard id and has no ownership gate).
create or replace function public.guard_soundoffs__own_open_start(p_guard uuid, p_at timestamptz)
returns table (id uuid, submitted_at timestamptz, shift text, detachment_id uuid)
language sql
stable
security definer
set search_path = ''
as $fn$
  select l.id, l.submitted_at, l.shift, l.detachment_id
    from (select s.id, s.guard_id, s.submitted_at, s.shift, s.detachment_id
            from public.guard_soundoffs s
           where s.guard_id = p_guard and s.type = 'start' and s.deleted_at is null and not s.filed_on_behalf
             -- before the cutoff (the production apply stamp of 20261207100001, which added filed_on_behalf and its derive trigger) the marker is only the column default: judge such a row by its submitter
             -- being one of the guard's current own logins. From the cutoff on the marker is derived for every writer (section 1a), so it is trusted; a NULL submitter never counts.
             and s.submitted_by is not null
             and (s.submitted_at >= timestamptz '2026-11-16 18:36:57+00'
                  or exists (select 1 from public.employees emp
                              where emp.id = s.guard_id and (s.submitted_by = emp.user_id or s.submitted_by = any (emp.linked_user_ids))))
           order by s.submitted_at desc, s.id desc
           limit 1) l
   where not exists (select 1 from public.guard_soundoffs e
                      where e.guard_id = l.guard_id and e.type = 'end' and e.deleted_at is null
                        and e.submitted_at > l.submitted_at and e.submitted_at <= p_at)
$fn$;
revoke execute on function public.guard_soundoffs__own_open_start(uuid, timestamptz) from public, anon, authenticated;

-- 2. What the app reads: the caller's own guard's open Start, whichever login filed it. Nothing for a login that does not own the guard, or an inactive one.
create or replace function public.my_open_start(p_guard uuid)
returns table (id uuid, submitted_at timestamptz, shift text, detachment_id uuid)
language sql
stable
security definer
set search_path = ''
as $fn$
  select o.id, o.submitted_at, o.shift, o.detachment_id
    from public.guard_soundoffs__own_open_start(p_guard, now()) o
   where (select public.is_active_user()) and (select public.caller_owns_employee(p_guard))
$fn$;
revoke execute on function public.my_open_start(uuid) from public, anon;
grant execute on function public.my_open_start(uuid) to authenticated;

-- 3. The trigger function (the trigger itself is unchanged).
create or replace function public.guard_soundoffs_open_start_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_open record;
  v_hdr  text;
  v_expected text;
begin
  if new.type not in ('start', 'end') or new.filed_on_behalf or new.deleted_at is not null then
    return new;
  end if;
  -- a staff backfill of the caller's own row (the backfill writer alone sends an edit_reason_code; it is open to the SA tier and to the admin tier): outside the rule; a plain guard is never staff, so the marker never exempts a guard
  if new.edit_reason_code is not null
     and exists (select 1 from public.profiles p where p.id = auth.uid() and p.status = 'active'
                  and (coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[] or public.has_admin_tier_role(p.roles))) then
    return new;
  end if;
  if auth.uid() is null or coalesce(auth.role(), '') = 'service_role' or new.submitted_by is distinct from auth.uid() or not public.caller_owns_employee(new.guard_id) then
    return new;
  end if;
  -- a replay of an earlier filing: the unique index on client_submission_id answers it
  if new.client_submission_id is not null
     and exists (select 1 from public.guard_soundoffs x where x.client_submission_id = new.client_submission_id) then
    return new;
  end if;

  if new.type = 'end' then
    -- #3241: an own End lands only on a live open Start, judged under the guard lock (a trash of that Start takes the same lock)
    -- p_at = infinity: an End already recorded closes the Start whatever its stamp (an own filing time may be up to 60 s ahead of now())
    select * into v_open from public.guard_soundoffs__own_open_start(new.guard_id, 'infinity'::timestamptz);
    if not found then
      raise exception using errcode = 'EWS03', message = 'no_open_start';
    end if;
    -- the Start the app judged the End against (jsonb, not json: json input accepts an escaped NUL that ->> cannot represent; a value that is not a uuid is a mismatch, compared as text, never cast)
    v_hdr := nullif(current_setting('request.headers', true), '');
    if v_hdr is not null and pg_input_is_valid(v_hdr, 'jsonb') then
      v_expected := v_hdr::jsonb ->> 'x-ew-expected-start';
      if v_expected is not null and lower(v_expected) is distinct from v_open.id::text then
        raise exception using errcode = 'EWS03', message = 'open_start_changed';
      end if;
    end if;
    -- the DTR pairs an End only with a strictly earlier Start: an End at or before its Start would land and leave the shift open
    if new.submitted_at is null or new.submitted_at <= v_open.submitted_at then
      raise exception using errcode = 'EWS03', message = 'end_not_after_start';
    end if;
    -- soundoff_work_date pairs the End with the latest live unclosed Start before it, WHOEVER filed it: another live Start (staff on behalf, or an own-time tie) after the open own Start and before this End would take the End instead
    if exists (select 1 from public.guard_soundoffs s
                where s.guard_id = new.guard_id and s.type = 'start' and s.deleted_at is null and s.id <> v_open.id
                  and s.submitted_at >= v_open.submitted_at and s.submitted_at < new.submitted_at) then
      raise exception using errcode = 'EWS03', message = 'later_start_by_staff';
    end if;
    return new;
  end if;

  -- #3240 / #3252: the Start of ANY login of this guard, closed only by an End already in effect AT the incoming Start's own time (an End dated after it, up to now(), does not close the earlier Start for it)
  if exists (select 1 from public.guard_soundoffs__own_open_start(new.guard_id, least(now(), new.submitted_at))) then
    raise exception using errcode = 'EWS02', message = 'open_start_exists';
  end if;
  return new;
end;
$fn$;
revoke execute on function public.guard_soundoffs_open_start_check() from public, anon, authenticated;

-- 4. Postconditions.
do $post$
declare
  v_problems text[] := '{}';
  v_src text; v_cfg text[]; v_def boolean; v_fn text;
begin
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.guard_soundoffs_open_start_check()'::regprocedure;
  if strpos(v_src, 'EWS03') = 0 or strpos(v_src, 'no_open_start') = 0 or strpos(v_src, 'open_start_changed') = 0 or strpos(v_src, 'x-ew-expected-start') = 0
     or strpos(v_src, 'guard_soundoffs__own_open_start') = 0 or strpos(v_src, 'EWS02') = 0 or strpos(v_src, 'least(now(), new.submitted_at)') = 0
     or strpos(v_src, 'end_not_after_start') = 0 or strpos(v_src, 'later_start_by_staff') = 0 or strpos(v_src, '''infinity''::timestamptz') = 0 then
    v_problems := array_append(v_problems, 'guard_soundoffs_open_start_check lost the helper call, a refusal (incl. end_not_after_start / later_start_by_staff), the header read, the infinity End bound or the Start time bound');
  end if;
  if v_def is not true or v_cfg is distinct from array['search_path=""'] then
    v_problems := array_append(v_problems, format('guard_soundoffs_open_start_check is not SECURITY DEFINER with search_path "" (%s)', v_cfg));
  end if;
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.guard_soundoffs_derive_filed_on_behalf()'::regprocedure;
  if v_def is not true or v_cfg is distinct from array['search_path=""'] or strpos(v_src, 'soundoff_guard_change_refused') = 0 or strpos(v_src, 'new.filed_on_behalf := true') = 0
     or has_function_privilege('authenticated', 'public.guard_soundoffs_derive_filed_on_behalf()', 'EXECUTE') or has_function_privilege('anon', 'public.guard_soundoffs_derive_filed_on_behalf()', 'EXECUTE')
     or has_function_privilege('public', 'public.guard_soundoffs_derive_filed_on_behalf()', 'EXECUTE') then
    v_problems := array_append(v_problems, format('guard_soundoffs_derive_filed_on_behalf is not SECURITY DEFINER with search_path "" and closed to session roles, or lost its rules (%s)', v_cfg));
  end if;
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.guard_soundoffs__own_open_start(uuid, timestamptz)'::regprocedure;
  if v_def is not true or v_cfg is distinct from array['search_path=""'] or strpos(v_src, 'filed_on_behalf') = 0 or strpos(v_src, 'deleted_at is null') = 0 or strpos(v_src, 'linked_user_ids') = 0 then
    v_problems := array_append(v_problems, format('guard_soundoffs__own_open_start is not SECURITY DEFINER with search_path "" or lost its filters (%s)', v_cfg));
  end if;
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.my_open_start(uuid)'::regprocedure;
  if v_def is not true or v_cfg is distinct from array['search_path=""'] or strpos(v_src, 'caller_owns_employee') = 0 or strpos(v_src, 'is_active_user') = 0 then
    v_problems := array_append(v_problems, format('my_open_start is not SECURITY DEFINER with search_path "" or lost its ownership / active gate (%s)', v_cfg));
  end if;
  if not has_function_privilege('authenticated', 'public.my_open_start(uuid)', 'EXECUTE')
     or has_function_privilege('anon', 'public.my_open_start(uuid)', 'EXECUTE')
     or has_function_privilege('public', 'public.my_open_start(uuid)', 'EXECUTE') then
    v_problems := array_append(v_problems, 'my_open_start is not executable by authenticated only (anon / PUBLIC must not)');
  end if;
  foreach v_fn in array array['public.guard_soundoffs__own_open_start(uuid, timestamptz)', 'public.guard_soundoffs_open_start_check()'] loop
    if has_function_privilege('authenticated', v_fn, 'EXECUTE') or has_function_privilege('anon', v_fn, 'EXECUTE') or has_function_privilege('public', v_fn, 'EXECUTE') then
      v_problems := array_append(v_problems, format('%s is executable by a session role or PUBLIC', v_fn));
    end if;
  end loop;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_soundoffs'::regclass and t.tgname = 'guard_soundoffs_open_start_trg' and t.tgenabled = 'O' and not t.tgisinternal
                   and t.tgfoid = to_regprocedure('public.guard_soundoffs_open_start_check()')
                   and (t.tgtype & 1) = 1 and (t.tgtype & 2) = 2 and (t.tgtype & 4) = 4)
     or 'guard_soundoffs_open_start_trg' < 'a0_guard_soundoff_lock_trg' or 'guard_soundoffs_open_start_trg' < 'guard_soundoffs_derive_filed_on_behalf_trg' then
    v_problems := array_append(v_problems, 'guard_soundoffs_open_start_trg is missing, disabled, re-bound, not a BEFORE INSERT row trigger, or sorts before the guard lock / the filed_on_behalf derivation');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'own_open_start_any_login postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
