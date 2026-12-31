-- supabase/migrations/20270404100000_typed_hours_edit_keeps_confirmation.sql
-- EW #703 (continues the 20270218100300 rules). A staff edit of a sound-off no longer removes the confirmation of a DTR record whose hours were typed by staff.
--
-- WHY. edit_guard_soundoff_locked clears confirmed_by / confirmed_at on the anchored cell (p_unconfirm_date) whatever the record is, to force DMC re-review of every edit. A record whose hours were typed by staff
--   does not change with the edit (rederive_dtr_cell returns early on a hand-edited record), so the confirmation was removed although the confirmed figure stayed the same.
--
-- OWNER DECISION (2026-12-31, "build #703", extending the 2026-12-30 rule "typed hours always stay, and the confirmation stays"): a record with typed hours keeps its confirmation when staff edit its sound-off.
--
-- WHAT. "Typed hours" is exactly d.manually_edited_at is not null and coalesce(d.hours_rendered, d.hours_worked) is not null. Only the un-confirm UPDATE of edit_guard_soundoff_locked gets that exclusion, in its WHERE,
--   so it is judged on the locked row version. Every other record is un-confirmed as before: one never hand-edited, and a hand-edited one without hours. The rights, locks, reason, report and period rules are untouched.
--
-- NO BACKFILL. A confirmation already removed stays removed (staff confirm it again); no data is changed.
--
-- HOW. Edited IN PLACE (the function is hot and another branch may edit it): the body is read from pg_proc, one anchor is replaced, the edit is asserted and the function re-created with its own signature,
--   SECURITY INVOKER and search_path = '' (the only SET it carries; anything else refuses). A body that already carries the edit is skipped with a notice; a body without the anchor refuses. No whole-body md5 pin.
--   Grants re-asserted: REVOKE ALL FROM public, anon, authenticated, GRANT EXECUTE TO service_role (h28).
--
-- PRE-CHECK (read-only on production, 2026-12-31): md5(prosrc) of edit_guard_soundoff_locked = 1cd030a6cd771521cf524069227bab79 (14094 chars). A mismatch = stop and look.
--
-- ROLLBACK (one transaction): the reverse replace. Read prosrc, replace the two added lines (the "#703 typed hours" comment and the "and not (d.manually_edited_at ...)" line, with their line breaks) with nothing,
--   and create or replace the function with the same signature, SECURITY INVOKER and search_path = '' (revoke / grant unchanged).
-- admin-tier-ok: edit_guard_soundoff_locked — 'admin' is a p_right label (the allow-list key); the tier itself is re-verified under the lock by guard_soundoff_pin_check (has_admin_tier_role), unchanged.
-- replay-ok: the edit reads only a function earlier migrations created; the postconditions are shape checks.

set local lock_timeout = '5s';

-- 1. edit_guard_soundoff_locked
do $edit$
declare
  v_src    text;
  v_out    text;
  v_cfg    text[];
  v_anchor text := $anchor$     where d.guard_id = v_guard and d.work_date = p_unconfirm_date and (d.confirmed_by is not null or d.confirmed_at is not null)
       and (p_right in ('admin', 'super-admin') or d.detachment_id is null$anchor$;
  v_edit   text := $new$     where d.guard_id = v_guard and d.work_date = p_unconfirm_date and (d.confirmed_by is not null or d.confirmed_at is not null)
       -- #703 typed hours: a record whose hours staff typed keeps its confirmation (the edit does not change them)
       and not (d.manually_edited_at is not null and coalesce(d.hours_rendered, d.hours_worked) is not null)
       and (p_right in ('admin', 'super-admin') or d.detachment_id is null$new$;
begin
  select p.prosrc, p.proconfig into v_src, v_cfg from pg_proc p
   where p.oid = to_regprocedure('public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)');
  if v_src is null then
    raise exception 'edit_guard_soundoff_locked does not exist: this migration edits it, it does not create it';
  end if;
  if position('#703 typed hours' in v_src) > 0 then
    raise notice 'edit_guard_soundoff_locked already carries the typed hours edit: skipping';
    return;
  end if;
  if position(v_anchor in v_src) = 0 then
    raise exception 'edit_guard_soundoff_locked: the un-confirm anchor is not in the live body: it has been edited since this migration was written; regenerate the edit rather than forcing it';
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

revoke all on function public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date) from public, anon, authenticated;
grant execute on function public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date) to service_role;

-- 2. Postconditions: every problem is collected and raised once.
do $post$
declare
  v_problems text[] := array[]::text[];
  v_src text;
  v_def boolean;
  v_cfg text[];
  v_sig constant text := 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)';
begin
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = v_sig::regprocedure;
  if v_def is not false or v_cfg is distinct from array['search_path=""'] then
    v_problems := v_problems || format('%s is not SECURITY INVOKER with search_path "" (%s)', v_sig, v_cfg);
  end if;
  if strpos(v_src, '#703 typed hours') = 0
     or strpos(v_src, 'and not (d.manually_edited_at is not null and coalesce(d.hours_rendered, d.hours_worked) is not null)') = 0 then
    v_problems := v_problems || format('%s does not exclude typed hours from the un-confirm', v_sig);
  end if;
  if strpos(v_src, '#180 orphan End') = 0 or strpos(v_src, 'ew.actor') = 0 or strpos(v_src, 'own_record_locked') = 0 or strpos(v_src, 'end_locked') = 0
     or strpos(v_src, 'end_report_pending') = 0 or strpos(v_src, 'interval ''30 minutes''') = 0 then
    v_problems := v_problems || format('%s lost one of its earlier rules', v_sig);
  end if;
  if has_function_privilege('authenticated', v_sig, 'EXECUTE') or has_function_privilege('anon', v_sig, 'EXECUTE') or has_function_privilege('public', v_sig, 'EXECUTE')
     or not has_function_privilege('service_role', v_sig, 'EXECUTE') then
    v_problems := v_problems || format('%s is not executable by service_role only', v_sig);
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'typed_hours_edit_keeps_confirmation postconditions not met: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
