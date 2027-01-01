-- merge_detachment(src, dst) carries the promotion orders to the kept site.
--
-- The printed site rows and the "no new order needed" reasons move to dst. The names and locations as printed stay as they are: an order is a record of what was
-- printed. Where both sites hold a reason for the same order and the same difference, the old site's one is recorded in detachment_merge_rows and dropped, and the
-- kept site's stays.
--
-- Patched in place on the live body (hot function): one block is inserted after the position history block; signature, SECURITY DEFINER, both SET clauses and the
-- grants are unchanged.
--
-- BACKOUT (before 20270328110300's, and before the tables of 20270416100000 are dropped): remove the lines from "-- promotion orders (begin)" to
-- "-- promotion orders (end)" inclusive from the live prosrc and CREATE OR REPLACE the function with what is left: that is the body this file replaced. Same clauses
-- (SECURITY DEFINER, search_path 'public', 'extensions', 'pg_temp', lock_timeout '15s') and the same grants (REVOKE EXECUTE FROM PUBLIC, anon, authenticated;
-- GRANT EXECUTE TO service_role).
DO $patch$
DECLARE
  v_src    text;
  v_cnt    int;
  v_anchor constant text := '  -- position history (end)' || chr(10);
  v_block  constant text := $block$  -- promotion orders (begin): drop the old site's reasons the kept site already holds (recorded), then move the rest and the printed site rows
  with d as (
    delete from promotion_order_waivers s where s.detachment_id = src
       and exists (select 1 from promotion_order_waivers x where x.detachment_id = dst and x.order_id = s.order_id and x.fingerprint = s.fingerprint)
    returning s.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'promotion_order_waivers', 'deleted', d.id::text, to_jsonb(d) from d;
  UPDATE promotion_order_waivers SET detachment_id = dst WHERE detachment_id = src;
  UPDATE promotion_order_sites SET detachment_id = dst WHERE detachment_id = src;
  -- promotion orders (end)
$block$;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure;
  IF strpos(v_src, 'promotion_order_sites') > 0 THEN
    RAISE NOTICE 'merge_detachment_promotion_orders: already patched, skipped';
    RETURN;
  END IF;
  v_cnt := (length(v_src) - length(replace(v_src, v_anchor, ''))) / length(v_anchor);
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'merge_detachment_promotion_orders: the position history anchor was found % times (expected once): the function changed since this file was written; nothing changed', v_cnt;
  END IF;
  EXECUTE format($f$create or replace function public.merge_detachment(src uuid, dst uuid) returns void language plpgsql security definer set search_path to 'public', 'extensions', 'pg_temp' set lock_timeout to '15s' as %L$f$,
                 replace(v_src, v_anchor, v_anchor || v_block));
END
$patch$;
REVOKE EXECUTE ON FUNCTION public.merge_detachment(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.merge_detachment(uuid, uuid) TO service_role;
