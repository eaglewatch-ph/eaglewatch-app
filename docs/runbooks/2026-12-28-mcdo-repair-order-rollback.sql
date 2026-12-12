-- docs/runbooks/2026-12-28-mcdo-repair-order-rollback.sql
-- ROLLBACK of supabase/migrations/20261228100100_mcdo_repair_order_and_notice_text.sql. OWNER-RUN ONLY, on the owner's go; dry-run first inside `begin; <this file's body>; rollback;`.
-- Never `supabase db push`.
-- Restores the 20261210100000 mcdo_reconcile body (oldest 200 error ROWS per run), drops mcdo_trigger_errors.repair_failed_at and puts the two notice descriptions back.
-- Safe at any time: no state depends on the column, and mcdo_reconcile is only called by the sender's daily run (a run in flight finishes on the old body).
-- Verify after: select prosrc ~ 'repair_failed_at' from pg_proc where proname = 'mcdo_reconcile' (false); the column is gone; both descriptions end "McDo sending page.".

begin;

create or replace function public.mcdo_reconcile() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_count    integer;
  v_found    uuid;
  v_current  uuid;
  v_client   uuid;
  v_changed  boolean := false;
  v_ins      integer := 0;
  v_ne       integer := 0;
  v_rec      integer := 0;
  v_flag     integer := 0;
  v_rep      integer := 0;
  v_repfail  integer := 0;
  v_tags     text[];
  v_ids      bigint[];
  v_opened   boolean := coalesce(current_setting('app.mcdo_dirty_batch', true), '') <> 'on';
  rec        record;
begin
  select count(*), (array_agg(c.id))[1] into v_count, v_found from public.clients c where c.name = 'McDonalds';
  select s.mcdo_client_id into v_current from public.mcdo_form_settings s;
  v_client := case when v_count = 1 then v_found else v_current end;
  if v_client is null then
    return jsonb_build_object('inserted', 0, 'to_not_eligible', 0, 'to_received', 0, 'flagged_locked', 0, 'client_changed', false, 'client_unresolved', true,
                              'trigger_repaired', 0, 'trigger_repair_failed', 0);
  end if;

  if v_opened then
    perform set_config('app.mcdo_dirty_batch', 'on', true);
    perform set_config('app.mcdo_dirty_queue', '[]', true);
  end if;

  for rec in
    select c.uir_id, array_agg(c.tag order by c.prio) as tags
      from (
        select e.uir_id, 'repair'::text as tag, 1 as prio
          from (select distinct x.uir_id
                  from (select te.uir_id from public.mcdo_trigger_errors te join public.guard_uirs g on g.id = te.uir_id
                         where te.repaired_at is null and te.uir_id is not null order by te.id limit 200) x) e
        union all
        select g.id, 'missing', 2 from public.guard_uirs g
         where g.client_id = v_client and g.review_status = 'approved' and g.deleted_at is null
           and not exists (select 1 from public.uir_mcdo_sends s where s.uir_id = g.id)
        union all
        select s.uir_id, 'to_not_eligible', 3 from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
         where s.state not in ('not_eligible', 'sent', 'skipped_duplicate', 'uncertain')
           and (g.client_id = v_client and g.review_status = 'approved' and g.deleted_at is null) is not true
        union all
        select s.uir_id, 'to_received', 4 from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
         where s.state = 'not_eligible' and g.client_id = v_client and g.review_status = 'approved' and g.deleted_at is null
        union all
        select s.uir_id, 'flag_locked', 5 from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
         where s.state in ('sent', 'skipped_duplicate', 'uncertain', 'sending')
           and s.ineligible_after_send is distinct from ((g.client_id = v_client and g.review_status = 'approved' and g.deleted_at is null) is not true)
      ) c
     group by c.uir_id
     order by c.uir_id
  loop
    perform 1 from public.guard_uirs g where g.id = rec.uir_id for no key update skip locked;
    if not found then continue; end if;
    v_tags := rec.tags;
    if v_tags[1] = 'repair' then
      select array_agg(te.id) into v_ids from public.mcdo_trigger_errors te where te.uir_id = rec.uir_id and te.repaired_at is null;
      if v_ids is null then
        -- another run repaired it between candidate capture and the lock: fall back to the row's other tag, if any
        v_tags := v_tags[2:array_length(v_tags, 1)];
        if coalesce(array_length(v_tags, 1), 0) = 0 then continue; end if;
      else
        begin
          perform public.mcdo_apply_state_rules(rec.uir_id, 'reconcile', true, true, false, v_client);
          update public.mcdo_trigger_errors set repaired_at = now() where id = any (v_ids);
          v_rep := v_rep + 1;
        exception when others then
          v_repfail := v_repfail + 1;
          raise notice 'mcdo_reconcile: trigger_repair_failed for UIR % (%)', rec.uir_id, sqlstate;
        end;
        continue;
      end if;
    end if;
    if v_tags[1] = 'missing' then
      if public.mcdo_apply_state_rules(rec.uir_id, 'reconcile', false, false, false, v_client) is not null then v_ins := v_ins + 1; end if;
    elsif v_tags[1] = 'to_not_eligible' then
      if public.mcdo_apply_state_rules(rec.uir_id, 'reconcile', false, false, false, v_client) is not null then v_ne := v_ne + 1; end if;
    elsif v_tags[1] = 'to_received' then
      if public.mcdo_apply_state_rules(rec.uir_id, 'reconcile', false, false, false, v_client) is not null then v_rec := v_rec + 1; end if;
    else
      perform public.mcdo_apply_state_rules(rec.uir_id, 'reconcile', false, false, false, v_client);
      v_flag := v_flag + 1;
    end if;
  end loop;

  if v_count = 1 and v_found is distinct from v_current then
    update public.mcdo_form_settings set mcdo_client_id = v_found, updated_at = now() where id;
    v_changed := true;
  end if;
  if v_opened then perform public.mcdo_chain_dirty_flush(); end if;
  return jsonb_build_object('inserted', v_ins, 'to_not_eligible', v_ne, 'to_received', v_rec, 'flagged_locked', v_flag,
                            'client_changed', v_changed, 'client_unresolved', v_count <> 1,
                            'trigger_repaired', v_rep, 'trigger_repair_failed', v_repfail);
end
$fn$;

revoke all on function public.mcdo_reconcile() from public, anon, authenticated;
grant execute on function public.mcdo_reconcile() to service_role;

alter table public.mcdo_trigger_errors drop column if exists repair_failed_at;

update public.notification_registry
   set description = 'McDo''s form keeps refusing or failing our sends. Sending is paused or backing off; check the McDo sending page.'
 where source = 'admin' and key = 'mcdo_form.send_failing';
update public.notification_registry
   set description = 'The first backlog day has been sent. Check McDo''s form and press continue on the McDo sending page.'
 where source = 'admin' and key = 'mcdo_form.canary_ready';

commit;
