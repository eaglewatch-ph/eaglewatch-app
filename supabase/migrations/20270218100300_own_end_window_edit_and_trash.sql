-- supabase/migrations/20270218100300_own_end_window_edit_and_trash.sql
-- EW #3342 (file 2 of 2; needs 20270218100200). A guard's own End of Duty is locked 30 minutes after filing; inside the 30 minutes the guard may fix hours / shift / store and the filing question is asked again; after that only another
-- person can correct it, never anyone on their own employee record. No report is ever deleted, withdrawn or edited by this file.
--
-- WHY. updateGuardSoundoff let a guard change the hours of an End they had filed (0.5-24) at any time, through edit_guard_soundoff_locked; nothing judged the new hours, so a guard could turn a 12 h End that owed an extension report into
--   an 8 h one (or the reverse) with no report, and an admin could do the same to their own record. The report trigger is AFTER INSERT only.
--
-- WHAT. Both RPCs restated from their live bodies, SECURITY INVOKER, search_path = '' (h33), same signatures; REVOKE ALL FROM public, anon, authenticated + GRANT EXECUTE TO service_role re-asserted (h28). Statuses are returned, never raised.
--   "Material change" = hours, shift, store (post) or type of a row whose OLD or NEW type is 'end' differs from the stored row, judged AFTER the lock and the pin check (hours compared as round(x, 2)). An unchanged value in a full-form submit is
--   a no-op, never a refusal; a reason-only or not-material patch behaves as before.
--   EDIT, statuses in evaluation order (after the pin statuses gone / conflict / refused / period_closed / unknown):
--     - not material (and no re-anchoring, below): as before.
--     - the actor owns the guard's record (employees.user_id / linked_user_ids, read FOR SHARE) and p_right <> 'own-report' (admins, super admins, own-site, cover): own_record_locked, in or out of the window.
--     - p_right = 'own-report': not the record's owner any more, or clock_timestamp() >= submitted_at + 30 minutes (read AFTER the guard lock, the row lock and the report locks): end_locked; then any linked report of any status:
--       end_report_linked; then the resulting store NULL: end_store_required; then the filing rule re-judged with end_report_judge: a report due and no patch.end_report reason: report_reason_missing. Otherwise the UPDATE, then the report
--       is FILED (end_report_file, a fresh id; none existed) when due. The patch key end_report ({reason, relief}; reason trimmed, cut at 1000) is allowed for own-report only.
--     - independent staff (not the owner, not own-report): a material change needs a non-empty edit_reason_code in the patch: reason_required (the direct admin form and the duplicates retag send one; the reason edit sends its own);
--       then any linked PENDING report: end_report_pending ("decide the report first"; decided reports are history and change nothing); then the existing store-move refusal report_linked.
--     - a row whose type changes to or from 'start' / 'end' (a Start or End retyped, a day-off made one) while the first later Start / End instant is an End re-anchors that End (and its report): the owner of the record gets
--       own_record_locked, independent staff get end_report_pending when a report is pending on it (an End retyped checks the End itself too).
--   Result of an ok edit: {status:'ok', report:'filed'|'none'}.
--   TRASH, statuses in order (after the pin statuses): an End: own-report (any own delete of an End, owner or not) end_locked; the actor owns the record own_record_locked; independent staff with a PENDING report linked to the End
--   end_report_pending (the bulk Trash deletes ascending, so a Start skipped for a pending report must not be followed by its End leaving an open Start), the same when the End it re-anchors (the first later Start / End instant, when that is an
--   End) has a pending report; a Start whose first later Start / End instant is an End: start_has_end for own-report or the record's owner (deleting the Start would re-anchor and re-price the End), end_report_pending for staff when a report is
--   pending on that End. Everything else as before.
--   WINDOW CLOCK: clock_timestamp() < submitted_at + interval '30 minutes', read after every lock it waits for (now() is the transaction start; a lock wait could cross the cutoff). No sliding: submitted_at never changes and there is no own
--   delete of an End, so no refile restarts the clock. lib/soundoff/end-edit-window.ts mirrors the rules; a test pins the two interval literals together.
--
-- ORDER (owner 2026-12-14). NOT marked apply-after-deploy: applied BEFORE the app deploys, on an explicit owner go (docs/agent-guide/schema.md). The old app against this database fails closed: a refused own edit is the generic
--   "Could not save the edit", a refused trash is "Couldn't move this sound-off to Trash"; an in-window edit from the old form carries no reason, so it is refused until the new app is live. Nothing gets looser. The new app against the OLD
--   database (apply skipped or rolled back) keeps its own checks; the database stays the authority. Activation boundary: an End filed in the 30 minutes before the apply is inside the window, an older one is closed. No data is changed.
--   RISK (stated, not fixed here): merge_detachment (20270130100100) updates duty_extensions before sound-offs, the opposite of this edit's order (guard lock, sound-off row, then the report rows): two sessions can deadlock (40P01), which the app
--   retries and then reports as "busy". The inversion was already possible on the report-linked store move; this widens it to every material End edit while a merge runs.
--
-- PRE-CHECK (read-only on production: supabase db query --read-only --remote=<ref>):
--   select md5(p.prosrc) from pg_proc p where p.oid = 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)'::regprocedure;   -- dafb65e68b02fc310b0c6ee94c34f231 (20270126110000)
--   select md5(p.prosrc) from pg_proc p where p.oid = 'public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)'::regprocedure;   -- 81da5f1f28bbcc9a83e4fe245eaee8e4 (20261223100000)
--   Both computed on the replayed local stack; a file applied over any other body refuses.
--
-- ROLLBACK (one transaction): re-run the create or replace function of public.edit_guard_soundoff_locked from 20270126110000_soundoff_report_store_and_home_read.sql and of public.trash_guard_soundoff_locked from
--   20261223100000_guard_soundoff_locked_writes.sql, both verbatim (their revoke / grant are unchanged), then roll back 20270218100200 (see its header). Keep the database rules in place during an app rollback: the old app only shows generic failures.
-- admin-tier-ok: edit_guard_soundoff_locked — 'admin' is a p_right label (the allow-list key); the tier itself is re-verified under the lock by guard_soundoff_pin_check (has_admin_tier_role), unchanged.
-- admin-tier-ok: trash_guard_soundoff_locked — 'admin' is a p_right label; the tier check lives in guard_soundoff_pin_check (has_admin_tier_role).
-- replay-ok: the guard reads only objects earlier migrations created.

set local lock_timeout = '5s';

-- 0. Guard: only the live and replayed bodies this file was written against; its own result is refused too (md5 differs), so a re-apply changes nothing it did not mean to.
do $pre$
declare
  v_edit  text;
  v_trash text;
begin
  select md5(p.prosrc) into v_edit  from pg_proc p where p.oid = to_regprocedure('public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)');
  select md5(p.prosrc) into v_trash from pg_proc p where p.oid = to_regprocedure('public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)');
  if v_edit is distinct from 'dafb65e68b02fc310b0c6ee94c34f231' then
    raise exception 'own_end_window_edit_and_trash: edit_guard_soundoff_locked is missing or not the body this migration was written against (md5 %); nothing changed', v_edit;
  end if;
  if v_trash is distinct from '81da5f1f28bbcc9a83e4fe245eaee8e4' then
    raise exception 'own_end_window_edit_and_trash: trash_guard_soundoff_locked is missing or not the body this migration was written against (md5 %); nothing changed', v_trash;
  end if;
  if to_regprocedure('public.end_report_judge(uuid, uuid, text, numeric, timestamptz)') is null
     or to_regprocedure('public.end_report_file(public.guard_soundoffs, date, numeric, text, text, boolean)') is null
     or to_regprocedure('public.guard_soundoff_pin_check(uuid, uuid, uuid, text, jsonb, jsonb, jsonb, date[])') is null then
    raise exception 'own_end_window_edit_and_trash: end_report_judge / end_report_file (20270218100200) or guard_soundoff_pin_check is missing; nothing changed';
  end if;
end
$pre$;

-- 1. Trash one row.
create or replace function public.trash_guard_soundoff_locked(
  p_actor uuid, p_id uuid, p_right text, p_expected_row jsonb, p_rows jsonb, p_cells jsonb, p_dates date[],
  p_actor_role text default null, p_ip text default null, p_user_agent text default null)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_guard  uuid;
  v_status text;
  v_n      integer;
  v_type   text;
  v_at     timestamptz;
  v_next_at   timestamptz;
  v_det    uuid;
  v_email  text;
  v_ip     text;
  v_owns   boolean;
  v_ends   uuid[];
begin
  if p_actor is null or p_id is null or p_right is null or p_expected_row is null or p_rows is null or p_cells is null or p_dates is null
     or p_right not in ('admin', 'own-report', 'own-site') then
    raise exception 'trash_guard_soundoff_locked: bad arguments' using errcode = '22023';
  end if;
  set local lock_timeout = '5s';

  select s.guard_id, s.type, s.submitted_at, s.detachment_id into v_guard, v_type, v_at, v_det from public.guard_soundoffs s where s.id = p_id;
  if v_guard is null then
    return jsonb_build_object('status', 'gone');
  end if;
  -- The per-guard lock FIRST (after any SA lock, before any row lock): see the header.
  perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_guard::text, 0));

  v_status := public.guard_soundoff_pin_check(v_guard, p_id, p_actor, p_right, p_expected_row, p_rows, p_cells, p_dates);
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;

  -- #3342: the type and instant judged below are the locked row's own (the pin proved the row is the one the app judged, but the read above came before the lock)
  select s.type, s.submitted_at into v_type, v_at from public.guard_soundoffs s where s.id = p_id;
  if v_type = 'end' then
    -- no own delete of an End at all (owner or not): the End is the report's anchor and the DTR's hours
    if p_right = 'own-report' then
      return jsonb_build_object('status', 'end_locked');
    end if;
    select (e.user_id = p_actor or p_actor = any (e.linked_user_ids)) into v_owns from public.employees e where e.id = v_guard for share;
    if coalesce(v_owns, false) then
      return jsonb_build_object('status', 'own_record_locked');
    end if;
  end if;
  if v_type in ('start', 'end') then
    -- deleting a Start OR an End re-anchors (and re-prices) the End that is the first later Start / End instant (soundoff_work_date: an End hangs on the latest live Start with no live End
    -- between, so without this End that later End would close the earlier Start): the same first-later-INSTANT read as the 2-day block below
    select o.submitted_at into v_next_at
      from public.guard_soundoffs o
     where o.guard_id = v_guard and o.deleted_at is null and o.type in ('start', 'end') and o.submitted_at > v_at
     order by o.submitted_at limit 1;
    select array_agg(o.id order by o.id) into v_ends
      from public.guard_soundoffs o
     where v_next_at is not null and o.guard_id = v_guard and o.deleted_at is null and o.type = 'end' and o.submitted_at = v_next_at;
    if v_type = 'start' and v_ends is not null then
      select (e.user_id = p_actor or p_actor = any (e.linked_user_ids)) into v_owns from public.employees e where e.id = v_guard for share;
      if p_right = 'own-report' or coalesce(v_owns, false) then
        return jsonb_build_object('status', 'start_has_end');
      end if;
    end if;
    -- independent staff: a pending report on the End itself or on the End it re-anchors is decided first (the bulk Trash walks ascending: a Start skipped below must not be followed by its End)
    if v_type = 'end' then
      v_ends := array_cat(array[p_id], v_ends);
    end if;
  end if;
  if v_ends is not null then
    perform 1 from public.duty_extensions e where e.soundoff_id = any (v_ends) order by e.id for update;
    perform 1 from public.undertime_reports u where u.soundoff_id = any (v_ends) order by u.id for update;
    if exists (select 1 from public.duty_extensions e where e.soundoff_id = any (v_ends) and e.review_status = 'pending')
       or exists (select 1 from public.undertime_reports u where u.soundoff_id = any (v_ends) and u.review_status = 'pending') then
      return jsonb_build_object('status', 'end_report_pending');
    end if;
  end if;

  -- #2355 R1-B4: an own-site delete rewrites only cells at stores still in the actor's scope (re-read under the lock)
  if p_right = 'own-site' and exists (
    select 1 from jsonb_array_elements(p_cells) c
     where not (nullif(c ->> 'detachment_id', '')::uuid = any (public.actor_scope_detachment_ids(p_actor)))
  ) then
    return jsonb_build_object('status', 'refused');
  end if;
  -- #2355 R1-B2: rederive_dtr_cell replays EVERY live row anchored to a rebuilt date, day-offs included: a day-off the app did not judge
  -- (its store's site right and payroll period) would be written by this delete
  if exists (
    select 1 from public.guard_soundoffs o
     where o.guard_id = v_guard and o.type = 'day_off' and o.deleted_at is null and o.detachment_id is not null
       and (o.submitted_at at time zone 'Asia/Manila')::date = any (p_dates)
       and not exists (select 1 from jsonb_array_elements(p_cells) c
                        where nullif(c ->> 'detachment_id', '')::uuid = o.detachment_id
                          and (c ->> 'work_date')::date = (o.submitted_at at time zone 'Asia/Manila')::date)
  ) then
    return jsonb_build_object('status', 'conflict');
  end if;
  -- #2355 R1-B3: when the next live Start / End after the target is an End more than 2 days later, the delete re-anchors that End, but the
  -- re-derive trigger rebuilds only +/- 2 days: its new cell would be neither judged nor rebuilt. Fail closed for every non-admin.
  -- #2355 R2-B3: strictly later only (soundoff_work_date is strict both ways: an End at the target's own instant neither anchors to it nor closes it, so a
  -- later End still depends on it); a tie never hides the End behind it.
  if p_right <> 'admin' and v_type in ('start', 'end') then
    -- #2355 R3-B1: judged by the first later INSTANT, not one row of it: a Start tied with an End there must not hide the End (it still anchors to the target)
    select o.submitted_at into v_next_at
      from public.guard_soundoffs o
     where o.guard_id = v_guard and o.deleted_at is null and o.type in ('start', 'end') and o.submitted_at > v_at
     order by o.submitted_at limit 1;
    if v_next_at is not null and v_next_at > v_at + interval '2 days' and exists (
      select 1 from public.guard_soundoffs o
       where o.guard_id = v_guard and o.deleted_at is null and o.type = 'end' and o.submitted_at = v_next_at) then
      return jsonb_build_object('status', 'unknown');
    end if;
  end if;

  -- the existing DTR re-derive trigger runs inside this transaction, under the lock
  update public.guard_soundoffs s set deleted_at = now(), deleted_by = p_actor where s.id = p_id and s.deleted_at is null;
  get diagnostics v_n = row_count;
  if v_n <> 1 then
    raise exception 'trash_guard_soundoff_locked: wrote % rows, rolled back', v_n;
  end if;
  -- #2355 R1-B9: the soft_delete audit row commits WITH the delete (as the restore's does), so a lost response that the app recovers from a re-read can never audit one
  -- deletion twice; the app writes none. Shape = lib/audit-log logAuditEvent (actor email / role label as the app resolves them, the request's ip / user agent as arguments;
  -- a malformed ip is NULL, never an abort).
  select lower(pr.email) into v_email from public.profiles pr where pr.id = p_actor;
  begin
    v_ip := host(nullif(btrim(p_ip), '')::inet);
  exception when others then
    v_ip := null;
  end;
  insert into public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
  values (p_actor, v_email, coalesce(nullif(p_actor_role, ''), 'system'), 'soundoff.soft_delete', 'guard_soundoffs', p_id::text, v_ip, nullif(p_user_agent, ''),
          jsonb_build_object('count', 1, 'ids', jsonb_build_array(p_id), 'guard_id', v_guard, 'detachment_id', v_det));
  return jsonb_build_object('status', 'ok');
end
$$;

-- 2. Edit one row.
create or replace function public.edit_guard_soundoff_locked(
  p_actor uuid, p_id uuid, p_right text, p_patch jsonb, p_expected_row jsonb, p_rows jsonb, p_cells jsonb, p_dates date[], p_unconfirm_date date)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_guard  uuid;
  v_status text;
  v_key    text;
  v_n      integer;
  v_old_det uuid;
  v_old_type text;
  v_moves  boolean;
  v_own    boolean;
  -- #3342
  v_old_shift text;
  v_old_hours numeric;
  v_at        timestamptz;
  v_new_type  text;
  v_new_det   uuid;
  v_new_shift text;
  v_new_hours numeric;
  v_material  boolean;
  v_retype    boolean := false;
  v_owns      boolean;
  v_next_at   timestamptz;
  v_targets   uuid[];
  v_any       boolean;
  v_pending   boolean;
  v_judge     record;
  v_file      boolean := false;
  v_reason    text;
  v_relief    boolean;
  v_row       public.guard_soundoffs;
begin
  if p_actor is null or p_id is null or p_right is null or p_patch is null or p_expected_row is null or p_rows is null or p_cells is null
     or p_dates is null or p_right not in ('admin', 'super-admin', 'own-report', 'own-site', 'cover')
     or jsonb_typeof(p_patch) <> 'object' or p_patch = '{}'::jsonb then
    raise exception 'edit_guard_soundoff_locked: bad arguments' using errcode = '22023';
  end if;
  -- the allow-list per right, BEFORE any lock: nothing a right may not set ever reaches the UPDATE
  for v_key in select jsonb_object_keys(p_patch) loop
    if v_key not in ('type', 'detachment_id', 'shift', 'hours_rendered', 'edit_reason_code', 'edit_reason_detail', 'end_report')
       or (v_key = 'type' and p_right not in ('admin', 'super-admin'))
       or (v_key = 'detachment_id' and p_right not in ('admin', 'super-admin', 'own-report'))
       or (v_key = 'end_report' and p_right <> 'own-report') then
      raise exception 'edit_guard_soundoff_locked: patch key not allowed for this right' using errcode = '22023';
    end if;
  end loop;
  -- the report the guard wrote for an in-window End edit: {"reason": text, "relief": "yes" | "no"}; anything else is a bad argument, not a missing reason
  if p_patch ? 'end_report' and (jsonb_typeof(p_patch -> 'end_report') <> 'object' or jsonb_typeof(p_patch -> 'end_report' -> 'reason') is distinct from 'string') then
    raise exception 'edit_guard_soundoff_locked: end_report must be an object with a text reason' using errcode = '22023';
  end if;
  set local lock_timeout = '5s';

  select s.guard_id, s.detachment_id, s.type into v_guard, v_old_det, v_old_type from public.guard_soundoffs s where s.id = p_id;
  if v_guard is null then
    return jsonb_build_object('status', 'gone');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_guard::text, 0));

  v_status := public.guard_soundoff_pin_check(v_guard, p_id, p_actor, p_right, p_expected_row, p_rows, p_cells, p_dates);
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;
  -- R1-B4: the post and type read above came before the lock, and the pin does not pin them across an A-B-A change; re-read them from the now-locked row so v_moves judges what is stored.
  -- #3342: the shift, hours and filing instant too, for the material-change test.
  select s.detachment_id, s.type, s.shift, s.hours_rendered, s.submitted_at into v_old_det, v_old_type, v_old_shift, v_old_hours, v_at from public.guard_soundoffs s where s.id = p_id;

  -- #3342: what the patch would leave stored, and whether that is a MATERIAL change to an End (hours / shift / store / type of a row that is, or becomes, an End)
  v_new_type  := case when p_patch ? 'type' then p_patch ->> 'type' else v_old_type end;
  v_new_det   := case when p_patch ? 'detachment_id' then nullif(p_patch ->> 'detachment_id', '')::uuid else v_old_det end;
  v_new_shift := case when p_patch ? 'shift' then p_patch ->> 'shift' else v_old_shift end;
  v_new_hours := case when p_patch ? 'hours_rendered' then nullif(p_patch ->> 'hours_rendered', '')::numeric else v_old_hours end;
  v_material  := (v_old_type = 'end' or v_new_type = 'end')
             and (v_new_type is distinct from v_old_type or v_new_det is distinct from v_old_det or v_new_shift is distinct from v_old_shift
                  or round(v_new_hours, 2) is distinct from round(v_old_hours, 2));
  -- a row whose type changes to or from 'start' / 'end' (a Start or End retyped, or a day-off made one) re-anchors the End that is the first later Start / End instant (the same read as
  -- trash_guard_soundoff_locked): its report moves with it
  v_targets := case when v_material then array[p_id] else null end;
  if v_new_type is distinct from v_old_type and (v_old_type in ('start', 'end') or v_new_type in ('start', 'end')) then
    select o.submitted_at into v_next_at
      from public.guard_soundoffs o
     where o.guard_id = v_guard and o.deleted_at is null and o.type in ('start', 'end') and o.submitted_at > v_at
     order by o.submitted_at limit 1;
    select array_agg(o.id order by o.id) into v_targets
      from public.guard_soundoffs o
     where v_next_at is not null and o.guard_id = v_guard and o.deleted_at is null and o.type = 'end' and o.submitted_at = v_next_at;
    v_retype := v_targets is not null;
    v_targets := case when v_material then array_cat(array[p_id], v_targets) else v_targets end;
  end if;

  if v_material or v_retype then
    -- the actor's own employee record (user_id or a linked login), read FOR SHARE on the row locked BY ID so a link committed before this statement is seen and one that commits later waits for this edit
    select (e.user_id = p_actor or p_actor = any (e.linked_user_ids)) into v_owns from public.employees e where e.id = v_guard for share;
    v_owns := coalesce(v_owns, false);
    if v_owns and p_right <> 'own-report' then
      return jsonb_build_object('status', 'own_record_locked');
    end if;
    -- the report rows, locked in the order the report writers use (the sound-off row is already locked by the pin check): a reviewer's decision cannot slip in, a report INSERT waits for this edit
    perform 1 from public.duty_extensions e where e.soundoff_id = any (v_targets) order by e.id for update;
    perform 1 from public.undertime_reports u where u.soundoff_id = any (v_targets) order by u.id for update;
    v_any := exists (select 1 from public.duty_extensions e where e.soundoff_id = any (v_targets))
          or exists (select 1 from public.undertime_reports u where u.soundoff_id = any (v_targets));
    v_pending := exists (select 1 from public.duty_extensions e where e.soundoff_id = any (v_targets) and e.review_status = 'pending')
              or exists (select 1 from public.undertime_reports u where u.soundoff_id = any (v_targets) and u.review_status = 'pending');

    if p_right = 'own-report' then
      -- the window is read NOW, after every lock above has been granted (now() is the transaction start; a lock wait could cross the cutoff)
      if not v_owns or clock_timestamp() >= v_at + interval '30 minutes' then
        return jsonb_build_object('status', 'end_locked');
      end if;
      if v_any then
        return jsonb_build_object('status', 'end_report_linked');
      end if;
      if v_new_det is null then
        return jsonb_build_object('status', 'end_store_required');
      end if;
      select * into v_judge from public.end_report_judge(v_guard, v_new_det, v_new_shift, v_new_hours, v_at);
      if v_judge.kind is not null then
        v_reason := left(regexp_replace(coalesce(p_patch -> 'end_report' ->> 'reason', ''), '^\s+|\s+$', '', 'g'), 1000);
        if v_reason = '' then
          return jsonb_build_object('status', 'report_reason_missing');
        end if;
        v_relief := coalesce(p_patch -> 'end_report' ->> 'relief', '') = 'yes';
        v_file := true;
      end if;
    else
      if v_material and nullif(btrim(coalesce(p_patch ->> 'edit_reason_code', '')), '') is null then
        return jsonb_build_object('status', 'reason_required');
      end if;
      if v_pending then
        return jsonb_build_object('status', 'end_report_pending');
      end if;
    end if;
  end if;

  -- #2695 / R1-B3: an End on the actor's OWN employee record stays inside 0.5-24 on this service-role path too (guard_soundoffs_hours_bound exempts the service role). The app checks
  -- first; this re-checks on the employee row locked BY ID (FOR SHARE, ownership read from the locked row, not filtered in the WHERE), so a link committed before this statement is seen and
  -- refused, and one that commits later waits for this edit: the same end state as linking after it.
  if p_patch ? 'hours_rendered' and nullif(p_patch ->> 'hours_rendered', '') is not null
     and ((p_patch ->> 'hours_rendered')::numeric < 0.5 or (p_patch ->> 'hours_rendered')::numeric > 24) then
    select (e.user_id = p_actor or p_actor = any (e.linked_user_ids)) into v_own
      from public.employees e where e.id = v_guard for share;
    if coalesce(v_own, false) then
      raise exception 'guard_soundoffs.hours_rendered out of range for this caller' using errcode = '23514';
    end if;
  end if;

  -- a changed post is refused while any report is linked (owner 2026-11-28). The sound-off row is locked FIRST, so a report INSERT for it (20270105110500 reads this row FOR SHARE)
  -- either already committed (seen below) or waits and then sees the new post; then the linked reports are locked so a reviewer's decision cannot slip in. Nothing is written.
  -- #2806: a row with NO post (detachment_id null) moves too when the patch turns it into, or out of, a day_off: the report-bearing End / Start of a no-post row would otherwise change type under its claim.
  v_moves := (p_patch ? 'detachment_id' and nullif(p_patch ->> 'detachment_id', '')::uuid is distinct from v_old_det)
          or (v_old_det is null
              and (not p_patch ? 'detachment_id' or nullif(p_patch ->> 'detachment_id', '') is null)
              and p_patch ? 'type' and ((p_patch ->> 'type') = 'day_off') is distinct from (v_old_type = 'day_off'));
  if v_moves then
    perform 1 from public.guard_soundoffs s where s.id = p_id for update;
    perform 1 from public.duty_extensions e where e.soundoff_id = p_id order by e.id for update;
    perform 1 from public.undertime_reports u where u.soundoff_id = p_id order by u.id for update;
    if exists (select 1 from public.duty_extensions e where e.soundoff_id = p_id)
       or exists (select 1 from public.undertime_reports u where u.soundoff_id = p_id) then
      return jsonb_build_object('status', 'report_linked');
    end if;
  end if;

  update public.guard_soundoffs s set
    type               = case when p_patch ? 'type' then p_patch ->> 'type' else s.type end,
    detachment_id      = case when p_patch ? 'detachment_id' then nullif(p_patch ->> 'detachment_id', '')::uuid else s.detachment_id end,
    shift              = case when p_patch ? 'shift' then p_patch ->> 'shift' else s.shift end,
    hours_rendered     = case when p_patch ? 'hours_rendered' then nullif(p_patch ->> 'hours_rendered', '')::numeric else s.hours_rendered end,
    edit_reason_code   = case when p_patch ? 'edit_reason_code' then p_patch ->> 'edit_reason_code' else s.edit_reason_code end,
    edit_reason_detail = case when p_patch ? 'edit_reason_detail' then p_patch ->> 'edit_reason_detail' else s.edit_reason_detail end,
    updated_at         = now(),
    last_edited_by     = p_actor
   where s.id = p_id and s.deleted_at is null;
  get diagnostics v_n = row_count;
  if v_n <> 1 then
    raise exception 'edit_guard_soundoff_locked: wrote % rows, rolled back', v_n;
  end if;

  -- #3342: the in-window own End now owes a report (the judge said so above): file it in the same transaction, bound to this End (a fresh row: none was linked)
  if v_file then
    select * into v_row from public.guard_soundoffs s where s.id = p_id;
    perform public.end_report_file(v_row, v_judge.work_date, v_judge.prescribed, v_judge.kind, v_reason, v_relief);
  end if;

  -- the DMC un-confirm of the anchored cell, in the SAME transaction (it used to be a separate best-effort statement)
  -- #2355 R1-B4: a non-admin un-confirms ONLY a cell the app judged (its detachment is in p_cells, or it has none: open by the owner rule). The detachment is part of this
  -- UPDATE's predicate, so it is re-evaluated on the cell's CURRENT row version after the row lock: a DAR reassignment to another store that lands between the DTR pin and here
  -- (DAR propagation does not take the guard lock) leaves that store's confirmation alone, whatever its payroll period.
  if p_unconfirm_date is not null then
    update public.dtr_entries d set confirmed_by = null, confirmed_at = null
     where d.guard_id = v_guard and d.work_date = p_unconfirm_date and (d.confirmed_by is not null or d.confirmed_at is not null)
       and (p_right in ('admin', 'super-admin') or d.detachment_id is null
            or exists (select 1 from jsonb_array_elements(p_cells) c
                        where nullif(c ->> 'detachment_id', '')::uuid = d.detachment_id and (c ->> 'work_date')::date = d.work_date));
  end if;
  return jsonb_build_object('status', 'ok', 'report', case when v_file then 'filed' else 'none' end);
end
$$;

revoke all on function public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text) from public, anon, authenticated;
revoke all on function public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date) from public, anon, authenticated;
grant execute on function public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text) to service_role;
grant execute on function public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date) to service_role;

-- 3. Postconditions: every problem is collected and raised once.
do $post$
declare
  v_problems text[] := array[]::text[];
  v_src text;
  v_def boolean;
  v_cfg text[];
  v_sig text;
begin
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)'::regprocedure;
  if v_def is not false or v_cfg is distinct from array['search_path=""'] or strpos(v_src, 'v_old_type') = 0 or strpos(v_src, 'report_linked') = 0 or strpos(v_src, 'linked_user_ids') = 0
     or strpos(v_src, 'own_record_locked') = 0 or strpos(v_src, 'end_locked') = 0 or strpos(v_src, 'end_report_linked') = 0 or strpos(v_src, 'end_store_required') = 0
     or strpos(v_src, 'report_reason_missing') = 0 or strpos(v_src, 'reason_required') = 0 or strpos(v_src, 'end_report_pending') = 0
     or strpos(v_src, 'clock_timestamp') = 0 or strpos(v_src, 'interval ''30 minutes''') = 0 or strpos(v_src, 'end_report_judge') = 0 or strpos(v_src, 'end_report_file') = 0 then
    v_problems := v_problems || format('edit_guard_soundoff_locked is not SECURITY INVOKER with search_path "" or lost one of its rules (%s)', v_cfg);
  end if;
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)'::regprocedure;
  if v_def is not false or v_cfg is distinct from array['search_path=""'] or strpos(v_src, 'soundoff.soft_delete') = 0
     or strpos(v_src, 'end_locked') = 0 or strpos(v_src, 'own_record_locked') = 0 or strpos(v_src, 'start_has_end') = 0 or strpos(v_src, 'end_report_pending') = 0 then
    v_problems := v_problems || format('trash_guard_soundoff_locked is not SECURITY INVOKER with search_path "" or lost one of its rules (%s)', v_cfg);
  end if;
  foreach v_sig in array array[
    'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)',
    'public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)'] loop
    if has_function_privilege('authenticated', v_sig, 'EXECUTE') or has_function_privilege('anon', v_sig, 'EXECUTE') or has_function_privilege('public', v_sig, 'EXECUTE')
       or not has_function_privilege('service_role', v_sig, 'EXECUTE') then
      v_problems := v_problems || format('%s is not executable by service_role only', v_sig);
    end if;
  end loop;
  if cardinality(v_problems) > 0 then
    raise exception 'own_end_window_edit_and_trash postconditions not met: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
