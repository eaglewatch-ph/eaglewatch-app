-- McDo sending: per-type "send as CASE CLOSED" tick (owner-approved 2026-11-17).
-- A mapping row with send_case_closed = true makes reports of that type go to McDo as CASE CLOSED instead of FOR FOLLOW-UP even inside the
-- 30-day window (lib/mcdo-form/status.ts defaultStatus). Precedence is unchanged: an SA-chosen status wins; an OPEN ongoing-equipment chain
-- keeps FOR FOLLOW-UP / PROGRESS REPORT TO FOLLOW; otherwise ticked => CASE CLOSED; otherwise the 30-day rule. The status is computed at
-- payload build time, so no report needs re-queueing for the seed below; a later tick change goes through mcdo_save_type_mapping, which
-- re-queues that type's unlocked reports exactly like any mapping change.
--
-- 1. the column. 2. the seed (a missing row is a no-op; 'Other Accident' deliberately stays false: accidents stay FOR FOLLOW-UP).
-- 3. mcdo_save_type_mapping gains a LAST parameter p_case_closed (null = keep the row's value on update, false on insert). The 7-argument
--    function is dropped first so the new one is the only overload (PostgREST cannot resolve two); the currently deployed app, which names
--    its 7 arguments, keeps working between this migration and the deploy. The body is the 20261210100000_mcdo_lock_order.sql section 7
--    body unchanged (locking order, invalidation, restamp, version bump) apart from the new column.
--
-- DEPLOY (owner go only; never `supabase db push`): dry run on prod inside `begin; <this file>; rollback;` first.

alter table public.mcdo_type_mappings add column send_case_closed boolean not null default false;

update public.mcdo_type_mappings set send_case_closed = true
 where our_type in (
   'Other Information', 'Brownout with Genset Power', 'Operational Policy Violation', 'Security Policy Violations',
   'Traffic / Drive Thru Parking', 'Lost and Found', 'Temporary Store Close', 'Customer Complaints',
   'Food Service Customer Complaint', 'Waste', 'Backdoor Policy Violation', 'Bag Inspection Violation', 'Uniform Violation',
   'Loitering / Overstaying', 'Using Cellphone while on Duty', 'Havi Delivery', 'Cash Short', 'Tardiness', 'Eating on Duty',
   'Employee Meal Violation', 'Unlogged / Unrecorded Waste', 'Cash Control Violation');

drop function public.mcdo_save_type_mapping(bigint, text, text, text, boolean, boolean, uuid);

create function public.mcdo_save_type_mapping(
  p_id bigint, p_colour text, p_type text, p_mcdo_type text, p_ongoing boolean, p_active boolean, p_actor uuid,
  p_case_closed boolean default null
) returns integer
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_colour  text := p_colour;
  v_type    text := p_type;
  v_version integer;
  v_cur     integer;
  v_set     uuid[];
  v_opened  boolean := coalesce(current_setting('app.mcdo_dirty_batch', true), '') <> 'on';
  x         uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('mcdo_save_type_mapping', 0));
  if p_id is null then
    insert into public.mcdo_type_mappings (our_colour, our_type, mcdo_type, ongoing, send_case_closed, active, updated_by, updated_at)
    values (p_colour, p_type, p_mcdo_type, p_ongoing, coalesce(p_case_closed, false), p_active, p_actor, now());
  else
    update public.mcdo_type_mappings
       set mcdo_type = p_mcdo_type, ongoing = p_ongoing, send_case_closed = coalesce(p_case_closed, send_case_closed), active = p_active,
           updated_by = p_actor, updated_at = now()
     where id = p_id
    returning our_colour, our_type into v_colour, v_type;
    if not found then
      raise exception 'mcdo mapping % not found', p_id using errcode = 'P0002';
    end if;
  end if;
  -- a plain read: only this function (serialised by the advisory lock above) moves the version
  select m.mapping_version into v_cur from public.mcdo_mapping_state m where m.id;
  if v_cur is null then
    raise exception 'mcdo mapping state row missing' using errcode = 'P0002';
  end if;
  select coalesce(array_agg(t.uir_id order by t.uir_id), '{}'::uuid[]) into v_set
    from (select s.uir_id
            from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
           where s.state <> 'not_eligible'
             and (public.mcdo_js_trim(g.incident_type) = public.mcdo_js_trim(v_type)
                  or (s.state in ('awaiting_ai', 'queued', 'sending') and s.mapping_version = v_cur))) t;
  foreach x in array v_set loop
    perform 1 from public.guard_uirs g where g.id = x for share;
    perform 1 from public.uir_mcdo_sends s where s.uir_id = x for update;
  end loop;
  if v_opened then
    perform set_config('app.mcdo_dirty_batch', 'on', true);
    perform set_config('app.mcdo_dirty_queue', '[]', true);
  end if;
  perform public.invalidate_mcdo_sends(v_set, null, v_type, 'mapping_changed');
  -- rows of OTHER types are unaffected by this mapping: re-stamp them to the new version (the changed type is never re-stamped: its rows
  -- went back through the classifier above, and a claimed one must still fail its begin). Types are compared trimmed, as the app resolves them.
  update public.uir_mcdo_sends s set mapping_version = v_cur + 1
    from public.guard_uirs g
   where g.id = s.uir_id and s.uir_id = any (v_set) and s.mapping_version = v_cur and s.state in ('awaiting_ai', 'queued', 'sending')
     and public.mcdo_js_trim(g.incident_type) is distinct from public.mcdo_js_trim(v_type);
  if v_opened then perform public.mcdo_chain_dirty_flush(); end if;
  update public.mcdo_mapping_state set mapping_version = mapping_version + 1, updated_by = p_actor, updated_at = now()
   where id returning mapping_version into v_version;
  if v_version is null then
    raise exception 'mcdo mapping state row missing' using errcode = 'P0002';
  end if;
  return v_version;
end
$fn$;

revoke all on function public.mcdo_save_type_mapping(bigint, text, text, text, boolean, boolean, uuid, boolean) from public, anon, authenticated;
grant execute on function public.mcdo_save_type_mapping(bigint, text, text, text, boolean, boolean, uuid, boolean) to service_role;
