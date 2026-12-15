-- supabase/migrations/20270222100000_orphan_end_removal_anchor.sql
-- EW #180 (continues the 20270218100300 rules). Removing or retyping an End no longer waits on an unrelated pending report on the End after it when that later End's anchor does not change.
--
-- WHY. trash_guard_soundoff_locked and edit_guard_soundoff_locked (20270218100300) treat the End at the first later Start / End instant as re-anchored whenever a Start or End is removed or retyped, and refuse
--   with end_report_pending when that later End has a pending report. But soundoff_work_date hangs an End on the latest live Start with no live End strictly between, else on its own date. So an End X that has no
--   Start before it (an orphan, or one whose earlier Starts are already closed by another End) moves nothing: the later End hangs on its own date with or without X. Staff trashing such an End were refused
--   because of a report that has nothing to do with it (X's OWN pending report still blocks, as before).
--
-- WHAT. Only the line that collects the later End(s) into the locked / judged set is narrowed. The later End is added unless the row is an End (trash; or an edit between End and a non-Start type) AND its anchor
--   cannot change, which is when either (a) a live Start sits at the very instant of the row (tied: soundoff_work_date compares strictly, so that Start anchors the later End with or without the row), or
--   (b) no live Start before the row is left open: every live Start earlier than the row has another live End in (Start, row instant], that other End (not the row) closing it either way.
--   Tie rule (mirrors soundoff_work_date, which compares submitted_at strictly both ways): a Start at the row's own instant is not closed by the row; an End at the row's own instant closes earlier Starts, so a second
--   End tied with the row keeps the later End where it is. A Start trashed or retyped, a row retyped to or from Start, and an End whose previous open Start exists all stay included, exactly as before.
--   The start_has_end rule, the own-record rules, the reason rule and every other status are untouched. No data is changed.
--
-- HOW. Edited IN PLACE (the two functions are hot and another branch may edit them): each body is read from pg_proc, one anchor line is replaced, the edit is asserted and the function re-created with its own signature,
--   SECURITY INVOKER and search_path = '' (the only SET it carries; anything else refuses). A body that already carries the edit is skipped with a notice; a body without the anchor refuses. No whole-body md5 pin.
--   Grants re-asserted: REVOKE ALL FROM public, anon, authenticated, GRANT EXECUTE TO service_role (h28).
--
-- PRE-CHECK (read-only on production): md5(prosrc) of the bodies this was written against (replayed local stack = production):
--   edit_guard_soundoff_locked f5ad257b28a19269949b49e0eabcce86 (12979 chars), trash_guard_soundoff_locked cac5ba8ea9f3c86109a7d0f21f565580 (7842 chars), soundoff_work_date 9992fa57edee34df6a99b0ac45c8a3c6 (unchanged here).
--
-- ROLLBACK (one transaction): re-run the create or replace function of both RPCs from 20270218100300_own_end_window_edit_and_trash.sql verbatim (their revoke / grant are unchanged).
-- admin-tier-ok: edit_guard_soundoff_locked — 'admin' is a p_right label (the allow-list key); the tier itself is re-verified under the lock by guard_soundoff_pin_check (has_admin_tier_role), unchanged.
-- admin-tier-ok: trash_guard_soundoff_locked — 'admin' is a p_right label; the tier check lives in guard_soundoff_pin_check (has_admin_tier_role).
-- replay-ok: the edits read only functions earlier migrations created; the postconditions are shape checks.

set local lock_timeout = '5s';

-- 1. trash_guard_soundoff_locked
do $trash$
declare
  v_src    text;
  v_out    text;
  v_cfg    text[];
  v_anchor text := $anchor$o.type = 'end' and o.submitted_at = v_next_at;
    if v_type = 'start' and v_ends is not null then$anchor$;
  v_edit   text := $edit$o.type = 'end' and o.submitted_at = v_next_at
       -- #180 orphan End: the later End is re-anchored only by a Start, or by an End that has a still-open live Start before it and no live Start at its own instant
       and (v_type = 'start' or (
             not exists (select 1 from public.guard_soundoffs t
                          where t.guard_id = v_guard and t.deleted_at is null and t.type = 'start' and t.submitted_at = v_at and t.id <> p_id)
             and exists (select 1 from public.guard_soundoffs q
                          where q.guard_id = v_guard and q.deleted_at is null and q.type = 'start' and q.submitted_at < v_at
                            and not exists (select 1 from public.guard_soundoffs e
                                             where e.guard_id = v_guard and e.deleted_at is null and e.type = 'end' and e.id <> p_id
                                               and e.submitted_at > q.submitted_at and e.submitted_at <= v_at))));
    if v_type = 'start' and v_ends is not null then$edit$;
begin
  select p.prosrc, p.proconfig into v_src, v_cfg from pg_proc p
   where p.oid = to_regprocedure('public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)');
  if v_src is null then
    raise exception 'trash_guard_soundoff_locked does not exist: this migration edits it, it does not create it';
  end if;
  if position('#180 orphan End' in v_src) > 0 then
    raise notice 'trash_guard_soundoff_locked already carries the orphan End edit: skipping';
    return;
  end if;
  if position(v_anchor in v_src) = 0 then
    raise exception 'trash_guard_soundoff_locked: the later-End anchor is not in the live body: it has been edited since this migration was written; regenerate the edit rather than forcing it';
  end if;
  if v_cfg is distinct from array['search_path=""'] then
    raise exception 'trash_guard_soundoff_locked: proconfig is % (expected only search_path = ""): restate every SET before editing', v_cfg;
  end if;
  v_out := replace(v_src, v_anchor, v_edit);
  if v_out = v_src or length(v_out) - length(v_src) <> length(v_edit) - length(v_anchor)
     or (length(v_src) - length(replace(v_src, v_anchor, ''))) <> length(v_anchor) then
    raise exception 'trash_guard_soundoff_locked: the edit did not change exactly one region by the expected bytes';
  end if;
  execute $head$create or replace function public.trash_guard_soundoff_locked(
  p_actor uuid, p_id uuid, p_right text, p_expected_row jsonb, p_rows jsonb, p_cells jsonb, p_dates date[],
  p_actor_role text default null, p_ip text default null, p_user_agent text default null)
returns jsonb
language plpgsql
security invoker
set search_path = ''$head$ || ' as ' || quote_literal(v_out);
end
$trash$;

-- 2. edit_guard_soundoff_locked
do $edit$
declare
  v_src    text;
  v_out    text;
  v_cfg    text[];
  v_anchor text := $anchor$o.type = 'end' and o.submitted_at = v_next_at;
    v_retype := v_targets is not null;$anchor$;
  v_edit   text := $new$o.type = 'end' and o.submitted_at = v_next_at
       -- #180 orphan End: the later End is re-anchored only when a Start is involved (this row was or becomes one), or an End is added / removed while a still-open live Start sits before it and no live Start at its own instant
       and (v_old_type = 'start' or v_new_type = 'start' or (
             not exists (select 1 from public.guard_soundoffs t
                          where t.guard_id = v_guard and t.deleted_at is null and t.type = 'start' and t.submitted_at = v_at and t.id <> p_id)
             and exists (select 1 from public.guard_soundoffs q
                          where q.guard_id = v_guard and q.deleted_at is null and q.type = 'start' and q.submitted_at < v_at
                            and not exists (select 1 from public.guard_soundoffs e
                                             where e.guard_id = v_guard and e.deleted_at is null and e.type = 'end' and e.id <> p_id
                                               and e.submitted_at > q.submitted_at and e.submitted_at <= v_at))));
    v_retype := v_targets is not null;$new$;
begin
  select p.prosrc, p.proconfig into v_src, v_cfg from pg_proc p
   where p.oid = to_regprocedure('public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)');
  if v_src is null then
    raise exception 'edit_guard_soundoff_locked does not exist: this migration edits it, it does not create it';
  end if;
  if position('#180 orphan End' in v_src) > 0 then
    raise notice 'edit_guard_soundoff_locked already carries the orphan End edit: skipping';
    return;
  end if;
  if position(v_anchor in v_src) = 0 then
    raise exception 'edit_guard_soundoff_locked: the later-End anchor is not in the live body: it has been edited since this migration was written; regenerate the edit rather than forcing it';
  end if;
  if v_cfg is distinct from array['search_path=""'] then
    raise exception 'edit_guard_soundoff_locked: proconfig is % (expected only search_path = ""): restate every SET before editing', v_cfg;
  end if;
  v_out := replace(v_src, v_anchor, v_edit);
  if v_out = v_src or length(v_out) - length(v_src) <> length(v_edit) - length(v_anchor)
     or (length(v_src) - length(replace(v_src, v_anchor, ''))) <> length(v_anchor) then
    raise exception 'edit_guard_soundoff_locked: the edit did not change exactly one region by the expected bytes';
  end if;
  execute $head$create or replace function public.edit_guard_soundoff_locked(
  p_actor uuid, p_id uuid, p_right text, p_patch jsonb, p_expected_row jsonb, p_rows jsonb, p_cells jsonb, p_dates date[], p_unconfirm_date date)
returns jsonb
language plpgsql
security invoker
set search_path = ''$head$ || ' as ' || quote_literal(v_out);
end
$edit$;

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
  if v_def is not false or v_cfg is distinct from array['search_path=""'] or strpos(v_src, '#180 orphan End') = 0
     or strpos(v_src, 'own_record_locked') = 0 or strpos(v_src, 'end_locked') = 0 or strpos(v_src, 'end_report_pending') = 0 or strpos(v_src, 'interval ''30 minutes''') = 0 then
    v_problems := v_problems || format('edit_guard_soundoff_locked is not SECURITY INVOKER with search_path "" and the orphan End edit, or lost one of its rules (%s)', v_cfg);
  end if;
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)'::regprocedure;
  if v_def is not false or v_cfg is distinct from array['search_path=""'] or strpos(v_src, '#180 orphan End') = 0
     or strpos(v_src, 'soundoff.soft_delete') = 0 or strpos(v_src, 'start_has_end') = 0 or strpos(v_src, 'end_report_pending') = 0 then
    v_problems := v_problems || format('trash_guard_soundoff_locked is not SECURITY INVOKER with search_path "" and the orphan End edit, or lost one of its rules (%s)', v_cfg);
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
    raise exception 'orphan_end_removal_anchor postconditions not met: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
