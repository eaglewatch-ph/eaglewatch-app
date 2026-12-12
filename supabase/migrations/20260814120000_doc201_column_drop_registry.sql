-- 201-list dropped-column alerting.
--
-- Three of the eight 201 grid columns are optional at source (APE, Chest PA,
-- LESC). When HR's export drops one, the import writes NOTHING for that type
-- and the previously-imported dates simply stay put. Until now the only
-- warning was an amber notice on the import preview — seen once, by whoever
-- happened to run the import, at the moment they were least able to act on it.
-- Whoever actually has to ask HR to restore the column was never told.
--
-- Two kinds, because they are two different problems with two different
-- remedies:
--   doc201_import.columns_dropped — an EVENT: this import dropped a column.
--     Fires once per committed import that dropped one (commitDoc201Import).
--   doc201_import.column_stale — a STATE: a dropped column has now stood still
--     longer than DOC201_IMPORT_STALE_DAYS (21), the same threshold at which a
--     missing import as a whole is treated as stale. Fires from the daily
--     doc201-import-reminder cron, re-nudging at most every 7 days and
--     immediately when WHICH columns are stale changes.
--
-- Audience mirrors doc201_import.stale (owner + global department managers +
-- deployment classification, since deployment runs the import) and adds the
-- MEDICAL classification: two of the three droppable columns are APE and Chest
-- PA, whose dates drive the medical dashboard card, the clinic-batch printouts
-- and the weekly medical digest. The medical officer is the person who notices
-- the consequence, so they should not have to hear it second-hand.

insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','doc201_import.columns_dropped','201 import dropped a column',
   'Fires when a committed 201-list import did not carry an optional column (APE / Chest PA / LESC). Nothing is blanked — those dates simply stay as of the last export that did carry the column, so the fix is at source, in HR''s export template.',
   'Deployment','medium',true,true,array['in_app','email'],false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"},{"t":"class_admin","c":"medical"}]'::jsonb,
   true,'2026-08-14'),
  ('admin','doc201_import.column_stale','201 column not imported in over 21 days',
   'Daily check: a 201 document type whose column has been dropped by every export for longer than the 21-day import-staleness threshold. Imports are arriving on time, so running another one will not clear it — the column has to be restored in the export template.',
   'Deployment','high',true,true,array['in_app','email'],false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"},{"t":"class_admin","c":"medical"}]'::jsonb,
   true,'2026-08-14')
on conflict (source, key) do nothing;

-- Re-nudge cursor for the column-staleness check. Format `YYYY-MM-DD|key,key`
-- (date + the fingerprint of WHICH columns were stale), so a newly-stale
-- column re-nudges immediately rather than waiting out the 7-day window.
-- Empty = never nudged.
insert into public.app_settings (key, value) values
  ('doc201.column_staleness.last_nudge','')
on conflict (key) do nothing;
