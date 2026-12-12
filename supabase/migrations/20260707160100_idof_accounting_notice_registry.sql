-- PR3 deliverable 2: accounting notification (Viber replacement). Registry kind
-- idof.accounting_notice fires (fire-and-forget) from createIdof / count-affecting
-- updateIdof and from the Command Center "Notify accounting" button; on send it
-- auto-stamps idof_entries.accounting_informed_at (only if empty). Optional
-- idof.accounting_extra_emails app_setting fans the email copy to non-app
-- accounting staff. No new tables.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin', 'idof.accounting_notice', 'IDOF filed — notify accounting',
   'A new or changed IDOF (authorized-manhour) entry that accounting should be informed of, replacing the old Viber step.',
   'Deployment', 'medium', false, true, array['in_app','email'], false,
   '[{"t":"class_admin","c":"accounting"},{"t":"class_manager","c":"accounting"},{"t":"owner"}]'::jsonb,
   true, '2026-07-07')
on conflict (source, key) do nothing;

insert into public.app_settings (key, value)
values ('idof.accounting_extra_emails', '')
on conflict (key) do nothing;
