-- merge_detachment(src, dst) carries the position history to the kept site.
--
-- The history moves BEFORE the roster does, so the outcome is the same whether the roster trigger runs at commit or at once: it finds src empty and dst equal.
-- A person who was on both sites keeps two lines for the same time; that is what happened. The end this merge gives their old-site line is marked merged_away
-- (they did not leave, so the change log skips it).
--
-- Patched in place on the live body (hot function): one block is inserted before the roster move; signature, SECURITY DEFINER, both SET clauses and the grants
-- are unchanged.
--
-- BACKOUT (before 20270328110100's): remove the lines from "-- position history (begin)" to "-- position history (end)" inclusive from the live prosrc and
-- CREATE OR REPLACE the function with what is left: that is the body this file replaced. Same clauses (SECURITY DEFINER, search_path 'public', 'extensions',
-- 'pg_temp', lock_timeout '15s') and the same grants (REVOKE EXECUTE FROM PUBLIC, anon, authenticated; GRANT EXECUTE TO service_role).
DO $patch$
DECLARE
  v_src    text;
  v_cnt    int;
  v_anchor constant text := '  UPDATE detachment_supervisors  SET detachment_id = dst WHERE detachment_id = src;' || chr(10);
  v_block  constant text := $block$  -- position history (begin): close what the roster no longer holds, mark the duplicates' ends, then move everything to the kept site
  perform public.supervisor_history_move(h.employee_id, h.detachment_id, null,
            least(public.supervisor_change_day(h.employee_id, (clock_timestamp() at time zone 'Asia/Manila')::date), (clock_timestamp() at time zone 'Asia/Manila')::date))
     from supervisor_position_history h
    where h.ended_on is null and h.detachment_id in (src, dst)
      and not exists (select 1 from detachment_supervisors s where s.detachment_id = h.detachment_id and s.employee_id = h.employee_id);
  update supervisor_position_history h set merged_away = true
   where h.detachment_id = src
     and h.ended_on = least(public.supervisor_change_day(h.employee_id, (clock_timestamp() at time zone 'Asia/Manila')::date), (clock_timestamp() at time zone 'Asia/Manila')::date)
     and not exists (select 1 from supervisor_position_history n where n.employee_id = h.employee_id and n.detachment_id = src and n.id <> h.id and n.started_on = h.ended_on)
     and h.employee_id in (select (m.row ->> 'employee_id')::uuid from detachment_merge_rows m
                            where m.merge_id = v_merge and m.table_name = 'detachment_supervisors' and m.action = 'deleted')
     and exists (select 1 from detachment_supervisors d where d.detachment_id = dst and d.employee_id = h.employee_id);
  UPDATE supervisor_position_history SET detachment_id = dst WHERE detachment_id = src;
  -- position history (end)
$block$;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure;
  IF strpos(v_src, 'supervisor_position_history') > 0 THEN
    RAISE NOTICE 'merge_detachment_position_history: already patched, skipped';
    RETURN;
  END IF;
  v_cnt := (length(v_src) - length(replace(v_src, v_anchor, ''))) / length(v_anchor);
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'merge_detachment_position_history: the roster-move anchor was found % times (expected once): the function changed since this file was written; nothing changed', v_cnt;
  END IF;
  EXECUTE format($f$create or replace function public.merge_detachment(src uuid, dst uuid) returns void language plpgsql security definer set search_path to 'public', 'extensions', 'pg_temp' set lock_timeout to '15s' as %L$f$,
                 replace(v_src, v_anchor, v_block || v_anchor));
END
$patch$;
REVOKE EXECUTE ON FUNCTION public.merge_detachment(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.merge_detachment(uuid, uuid) TO service_role;
