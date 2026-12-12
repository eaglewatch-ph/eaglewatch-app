-- PR6c lead alerts & digests: per-channel dispatch stamps + registry + settings.
-- Tables website_inquiries / website_applications already exist (20260614031350).

-- 1. Per-channel dispatch stamps (NULL = not yet dispatched). The scan-and-stamp
--    cron mirrors notifications.email_sent_at.
alter table public.website_inquiries
  add column if not exists alert_emailed_at timestamptz,
  add column if not exists alert_smsed_at   timestamptz;
alter table public.website_applications
  add column if not exists alert_emailed_at timestamptz,
  add column if not exists alert_smsed_at   timestamptz;

-- 2. Partial indexes keep the */5 scan cheap (only un-emailed rows).
create index if not exists website_inquiries_unemailed_idx
  on public.website_inquiries (created_at) where alert_emailed_at is null;
create index if not exists website_applications_unemailed_idx
  on public.website_applications (created_at) where alert_emailed_at is null;

-- 3. Per-funnel email kill-switch: add 'email' to the existing in-app channels.
--    The dispatch cron only emails funnels whose registry row is enabled AND has
--    'email' in channels (owner can disable lead email without touching the app).
update public.notification_registry
  set channels = array_append(channels, 'email')
  where source = 'admin'
    and key in ('website.new_inquiry', 'website.new_application')
    and not (channels @> array['email']);

-- 4. Digest registry row (owner kill-switch for the twice-weekly digest).
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','website.leads_digest','Website leads digest',
   'Twice-weekly summary of new / won / lost / stale website leads.',
   'Website & Leads','medium',false,true,array['email'],false,
   '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb,false,'2026-06-16')
on conflict (source, key) do nothing;

-- 5. Digest window state + dormant SMS recipient (empty = first-run / unset).
insert into public.app_settings (key, value) values
  ('website_leads.last_digest_at', ''),
  ('website_leads.sms_recipient',  '')
on conflict (key) do nothing;
