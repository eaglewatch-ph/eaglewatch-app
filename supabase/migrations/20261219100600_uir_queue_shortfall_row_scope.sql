-- supabase/migrations/20261219100600_uir_queue_shortfall_row_scope.sql
-- PR B, migration G (plan: ~/claude-notes/plans/2026-11-17-ew-pr-b-plan.md, Task 17 + Revision 3 #10, #11). Closes #2260, PR A R2-F2 and #2278 (with the app change).
--
-- uir_queue_section and uir_shortfall_by_guard matched the viewer's own scope as `store_id = any(p_store_ids) or detachment_id = any(p_detachment_ids)`.
-- A row at a COVERED detachment whose store is one of the viewer's own stores therefore counted as OWN (the queue "No UIR" card's own row aggregated covered-site
-- days; bulk selection capped before removing the view-only rows). The rule lib/uir/row-scope.ts applies app-side is the one used here: a row with a
-- detachment is judged by its detachment, the STORE arm applies only to a row WITHOUT one:
--     detachment_id = any(dets) or (detachment_id is null and store_id = any(stores))
--
-- ANCHORED IN-PLACE EDIT of the live body (read with pg_get_functiondef, so every other line, the language, volatility, SECURITY INVOKER and
-- `set search_path = public` are carried verbatim): anchor present -> replace; replacement present -> skip; neither -> raise. Postconditions and the
-- grants run on every path (h28/h33). The signatures are unchanged.
--
-- ROLLBACK: put the old predicate back, `(u.store_id = ANY($2) OR u.detachment_id = ANY($3))` in uir_queue_section and
-- `(a.store_id = any(p_store_ids) or a.detachment_id = any(p_detachment_ids))` in uir_shortfall_by_guard (replace the new text by the old one the same way).

set local lock_timeout = '5s';

do $g$
declare
  c_fn     constant regprocedure := 'public.uir_queue_section(uuid[],uuid[],text,uuid,text,timestamptz,timestamptz,text,boolean,integer,integer,uuid[])'::regprocedure;
  c_anchor constant text := 'AND (u.store_id = ANY($2) OR u.detachment_id = ANY($3))';
  c_repl   constant text := 'AND (u.detachment_id = ANY($3) OR (u.detachment_id IS NULL AND u.store_id = ANY($2)))';
  v_def text;
begin
  v_def := pg_get_functiondef(c_fn);
  if position(c_repl in v_def) > 0 then
    raise notice 'uir_queue_section: row-scope predicate already in place, skipping the edit';
  elsif position(c_anchor in v_def) > 0 then
    execute replace(v_def, c_anchor, c_repl);
  else
    raise exception 'uir_queue_section: neither the old nor the new predicate found, nothing changed';
  end if;
  v_def := pg_get_functiondef(c_fn);
  if position(c_repl in v_def) = 0 or position(c_anchor in v_def) > 0 then
    raise exception 'uir_queue_section: postcondition failed (predicate)';
  end if;
  if (select p.prosecdef or p.provolatile <> 's' or p.proconfig is distinct from array['search_path=public']::text[] from pg_proc p where p.oid = c_fn) then
    raise exception 'uir_queue_section: postcondition failed (SECURITY INVOKER / STABLE / search_path=public)';
  end if;
end
$g$;
revoke execute on function public.uir_queue_section(uuid[], uuid[], text, uuid, text, timestamptz, timestamptz, text, boolean, integer, integer, uuid[]) from public, anon;
grant execute on function public.uir_queue_section(uuid[], uuid[], text, uuid, text, timestamptz, timestamptz, text, boolean, integer, integer, uuid[]) to authenticated, service_role;

do $g$
declare
  c_fn     constant regprocedure := 'public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid)'::regprocedure;
  c_anchor constant text := 'and (a.store_id = any(p_store_ids) or a.detachment_id = any(p_detachment_ids))';
  c_repl   constant text := 'and (a.detachment_id = any(p_detachment_ids) or (a.detachment_id is null and a.store_id = any(p_store_ids)))';
  v_def text;
begin
  v_def := pg_get_functiondef(c_fn);
  if position(c_repl in v_def) > 0 then
    raise notice 'uir_shortfall_by_guard: row-scope predicate already in place, skipping the edit';
  elsif position(c_anchor in v_def) > 0 then
    execute replace(v_def, c_anchor, c_repl);
  else
    raise exception 'uir_shortfall_by_guard: neither the old nor the new predicate found, nothing changed';
  end if;
  v_def := pg_get_functiondef(c_fn);
  if position(c_repl in v_def) = 0 or position(c_anchor in v_def) > 0 then
    raise exception 'uir_shortfall_by_guard: postcondition failed (predicate)';
  end if;
  if (select p.prosecdef or p.provolatile <> 's' or p.proconfig is distinct from array['search_path=public']::text[] from pg_proc p where p.oid = c_fn) then
    raise exception 'uir_shortfall_by_guard: postcondition failed (SECURITY INVOKER / STABLE / search_path=public)';
  end if;
end
$g$;
revoke execute on function public.uir_shortfall_by_guard(uuid[], uuid[], date, date, uuid) from public, anon;
grant execute on function public.uir_shortfall_by_guard(uuid[], uuid[], date, date, uuid) to authenticated, service_role;
