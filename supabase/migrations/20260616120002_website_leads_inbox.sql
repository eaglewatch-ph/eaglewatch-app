-- Website Leads inbox (PR6b): admin RLS, assignee, registry rows, new-lead trigger.
-- Tables website_inquiries / website_applications already exist (20260614031350).
-- Both tables already GRANT table-wide to authenticated; RLS (enabled, currently
-- policy-less = default deny) is the real gate, so no GRANTs are added here.

-- 1. Admin-scoped RLS. INSERT stays closed (service-role only — the site inserts).
--    Coarse admin gate via the recursion-safe is_admin() helper; the FINE write
--    gate (read-only admins) is requireSectionEdit('website-leads') in the action
--    layer (CLAUDE.md invariant #17).
create policy "website_inquiries_admin_select" on public.website_inquiries
  for select to authenticated using ((select public.is_admin()));
create policy "website_inquiries_admin_update" on public.website_inquiries
  for update to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));

create policy "website_applications_admin_select" on public.website_applications
  for select to authenticated using ((select public.is_admin()));
create policy "website_applications_admin_update" on public.website_applications
  for update to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));

-- 2. Assignee column on both tables. ON DELETE SET NULL so offboarding an admin
--    doesn't orphan rows (spec §11).
alter table public.website_inquiries
  add column if not exists assigned_to uuid references auth.users(id) on delete set null;
alter table public.website_applications
  add column if not exists assigned_to uuid references auth.users(id) on delete set null;

-- 3. Registry rows (source 'admin'). route_via_registry=false: the trigger writes
--    the broadcast row directly; audience is documentary only. channels in_app
--    only (email to ops already sent by the site's Resend; SMS is PR6c).
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','website.new_inquiry','New website inquiry',
   'A prospective client submitted the contact form on eaglewatch.ph.',
   'Website & Leads','high',true,true,'{in_app}',true,
   '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb,false,'2026-06-15'),
  ('admin','website.new_application','New job application',
   'A job-seeker submitted the careers application on eaglewatch.ph.',
   'Website & Leads','high',true,true,'{in_app}',true,
   '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb,false,'2026-06-15'),
  -- Personal kind: an admin assigned a lead to a specific user (Task 21).
  ('personal','website.lead_assigned','Lead assigned to you',
   'An admin assigned a website lead to you.',
   'Website & Leads','medium',true,true,'{in_app}',false,
   '[{"t":"specific_users"}]'::jsonb,false,'2026-06-15')
on conflict (source, key) do nothing;

-- 4. Producer: AFTER INSERT trigger. SECURITY DEFINER so it can write
--    admin_notifications regardless of the inserting role. Honors the registry
--    kill-switch (returns early when the kind is disabled/unseeded).
create or replace function public.notify_new_website_lead()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_key text;
  v_title text;
  v_body text;
  v_enabled boolean;
begin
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
    return new; -- kill-switch honored (or kind unseeded) → no notification
  end if;

  insert into public.admin_notifications
    (type, priority, title, body, resource_type, resource_id, status, payload)
  values
    (v_key, 'high', v_title, coalesce(nullif(v_body, ''), 'New lead'),
     tg_table_name, new.id, 'unread',
     jsonb_build_object('resource_id', new.id::text));

  return new;
end;
$$;

drop trigger if exists trg_notify_new_inquiry on public.website_inquiries;
create trigger trg_notify_new_inquiry
  after insert on public.website_inquiries
  for each row execute function public.notify_new_website_lead();

drop trigger if exists trg_notify_new_application on public.website_applications;
create trigger trg_notify_new_application
  after insert on public.website_applications
  for each row execute function public.notify_new_website_lead();
