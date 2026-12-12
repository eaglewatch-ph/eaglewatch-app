-- Restore path for website_leads_trash.
--
-- WHY THIS EXISTS: a restore re-INSERTs the archived row, which fired the
-- existing `notify_new_website_lead` AFTER-INSERT trigger — so putting a lead
-- back rang the "New website inquiry" bell as though it had just arrived. Found
-- by a live round-trip smoke, not by any test or type-check.
--
-- Two parts:
--   1. A transaction-local escape hatch in the trigger. `current_setting(...,
--      true)` returns NULL rather than raising when the GUC is unset, so normal
--      inserts are completely unaffected.
--   2. A SECURITY DEFINER restore function that sets the flag and does the
--      insert + trash-delete in ONE transaction — which also removes the
--      half-restored window the two-step app-side version had (row back in the
--      table but still sitting in the trash).
--
-- The trigger body below is the LIVE definition (pg_get_functiondef) with only
-- the guard added — nothing else is reformatted or changed.

CREATE OR REPLACE FUNCTION public.notify_new_website_lead()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_key text;
  v_title text;
  v_body text;
  v_enabled boolean;
begin
  -- Restore-in-progress: this row is not a newly arrived lead.
  if coalesce(current_setting('app.skip_new_lead_notify', true), '') = 'on' then
    return new;
  end if;

  if tg_table_name = 'website_inquiries' then
    v_key := 'website.new_inquiry';
    v_title := 'New website inquiry — ' || coalesce(nullif(new.company, ''), 'Unknown company');
    v_body := concat_ws(' · ',
      nullif(new.contact_person, ''),
      case when new.num_guards is not null then new.num_guards::text || ' guards' end,
      nullif(new.site_details, ''));
  else
    v_key := 'website.new_application';
    v_title := 'New job application — ' || coalesce(nullif(new.full_name, ''), 'Applicant');
    v_body := concat_ws(' · ', nullif(new.position, ''), nullif(new.experience, ''));
  end if;

  select enabled into v_enabled
  from public.notification_registry
  where source = 'admin' and key = v_key;
  if v_enabled is distinct from true then
    return new;
  end if;

  insert into public.admin_notifications
    (type, priority, title, body, resource_type, resource_id, status, payload)
  values
    (v_key, 'high', v_title, coalesce(nullif(v_body, ''), 'New lead'),
     tg_table_name, new.id, 'unread',
     jsonb_build_object('resource_id', new.id::text));

  return new;
end;
$function$;


CREATE OR REPLACE FUNCTION public.restore_website_lead(p_trash_id uuid)
 RETURNS TABLE (source_table text, lead_id uuid, label text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_entry public.website_leads_trash%rowtype;
begin
  select * into v_entry from public.website_leads_trash where id = p_trash_id;
  if not found then
    raise exception 'trash entry % not found', p_trash_id using errcode = 'no_data_found';
  end if;

  -- Suppress the new-lead bell for this transaction only.
  perform set_config('app.skip_new_lead_notify', 'on', true);

  -- jsonb_populate_record maps the archived payload back onto the real row type,
  -- so the lead returns with its original id, status, assignee, timestamps and
  -- meta breadcrumbs. ON CONFLICT DO NOTHING makes a double-submit harmless.
  if v_entry.source_table = 'website_inquiries' then
    insert into public.website_inquiries
    select * from jsonb_populate_record(null::public.website_inquiries, v_entry.payload)
    on conflict (id) do nothing;
  elsif v_entry.source_table = 'website_applications' then
    insert into public.website_applications
    select * from jsonb_populate_record(null::public.website_applications, v_entry.payload)
    on conflict (id) do nothing;
  else
    raise exception 'unknown source_table %', v_entry.source_table;
  end if;

  delete from public.website_leads_trash where id = p_trash_id;

  source_table := v_entry.source_table;
  lead_id      := v_entry.lead_id;
  label        := v_entry.label;
  return next;
end;
$function$;

-- App-gated (Super Admin / Department Manager in actions.ts) and called through
-- the service-role client, so no direct grant to authenticated.
REVOKE ALL ON FUNCTION public.restore_website_lead(uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_website_lead(uuid) TO service_role;
