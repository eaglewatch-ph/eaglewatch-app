-- supabase/migrations/20261230100400_uir_scope_count_row_scope.sql
-- Closes no issue: hand-off item 4, PR B pr-notes follow-up (20261219100600 moved uir_queue_section and uir_shortfall_by_guard to the row-scope rule but missed the "Total UIR" card).
--
-- uir_scope_count (the "Total UIR" card of the SA UIR page, QueueSection.tsx) still matched the viewer's own scope as
-- `store_id = any($1) or detachment_id = any($2)`. The card passes the same detachment list as the list sections (listDetIds: own + covered detachments), so a UIR at a
-- covered detachment in that list still counts. What the old predicate wrongly counted was a row whose detachment is NOT in the supplied list although its store IS
-- in the store list (the SA narrows the page's detachment filter, a failed coverage read, an admin's cross-client row): the total included it, uir_queue_section did not. Same rule as 20261219100600 and lib/uir/row-scope.ts: a row with a detachment is judged by its
-- detachment, the STORE arm applies only to a row WITHOUT one:
--     detachment_id = any(dets) or (detachment_id is null and store_id = any(stores))
--
-- ANCHORED IN-PLACE EDIT of the live body (read with pg_get_functiondef, so every other line, the language, volatility, SECURITY INVOKER and
-- `set search_path = public` are carried verbatim): anchor present -> replace; replacement present -> skip; neither -> raise. Postconditions and the
-- grants run on every path (h28/h33). The signature is unchanged.
--
-- Pre-apply fingerprint (prod, read-only, 2026-11-23): md5(pg_get_functiondef('public.uir_scope_count(uuid[],uuid[],text,uuid,timestamptz,timestamptz,text)'::regprocedure))
-- = 49bae97a3e8c9caf8de7a85b3bf06cf8 (also the value on a local replay of the migrations before this file). Informational only: the edit is anchored, not pinned to it.
--
-- ROLLBACK: put the old predicate back the same way, i.e. replace
--   `AND (u.detachment_id = ANY($2) OR (u.detachment_id IS NULL AND u.store_id = ANY($1)))`
-- by `AND (u.store_id = ANY($1) OR u.detachment_id = ANY($2))` in pg_get_functiondef('public.uir_scope_count(...)'::regprocedure) and execute the result.

set local lock_timeout = '5s';

do $g$
declare
  c_fn     constant regprocedure := 'public.uir_scope_count(uuid[],uuid[],text,uuid,timestamptz,timestamptz,text)'::regprocedure;
  c_anchor constant text := 'AND (u.store_id = ANY($1) OR u.detachment_id = ANY($2))';
  c_repl   constant text := 'AND (u.detachment_id = ANY($2) OR (u.detachment_id IS NULL AND u.store_id = ANY($1)))';
  v_def text;
begin
  v_def := pg_get_functiondef(c_fn);
  if position(c_repl in v_def) > 0 then
    raise notice 'uir_scope_count: row-scope predicate already in place, skipping the edit';
  elsif position(c_anchor in v_def) > 0 then
    execute replace(v_def, c_anchor, c_repl);
  else
    raise exception 'uir_scope_count: neither the old nor the new predicate found, nothing changed';
  end if;
  v_def := pg_get_functiondef(c_fn);
  if position(c_repl in v_def) = 0 or position(c_anchor in v_def) > 0 then
    raise exception 'uir_scope_count: postcondition failed (predicate)';
  end if;
  if (select p.prosecdef or p.provolatile <> 's' or p.proconfig is distinct from array['search_path=public']::text[] from pg_proc p where p.oid = c_fn) then
    raise exception 'uir_scope_count: postcondition failed (SECURITY INVOKER / STABLE / search_path=public)';
  end if;
end
$g$;
revoke execute on function public.uir_scope_count(uuid[], uuid[], text, uuid, timestamptz, timestamptz, text) from public, anon;
grant execute on function public.uir_scope_count(uuid[], uuid[], text, uuid, timestamptz, timestamptz, text) to authenticated, service_role;
