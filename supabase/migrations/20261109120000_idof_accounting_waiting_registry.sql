-- Weekly reminder to Accounting: IDOF lines sent to Accounting 7+ days ago and still not acknowledged
-- (the hub's "Waiting on Accounting" ledger rule). Fired by the Vercel cron /api/cron/idof-accounting-waiting,
-- gated on this registry row (enabled + email channel). Audience mirrors idof.accounting_notice
-- (Accounting admins + managers + owner). Owner approved the reminder, so it ships enabled. No new tables.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin', 'idof.accounting_waiting', 'IDOF waiting on Accounting',
   'Weekly reminder listing IDOF lines sent to Accounting 7 or more days ago that Accounting has not yet acknowledged.',
   'Deployment', 'low', true, true, array['in_app','email'], false,
   '[{"t":"owner"},{"t":"class_admin","c":"accounting"},{"t":"class_manager","c":"accounting"}]'::jsonb,
   true, '2026-11-09')
on conflict (source, key) do nothing;
