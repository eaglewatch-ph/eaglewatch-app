-- Owner-tunable "due soon" reminder window for LMS re-certification.
-- How many days before a module's refresher due date it starts counting as due_soon —
-- drives BOTH the daily recert sweep (guard + supervisor nudges) and the portal badge +
-- admin lenses via lib/training/recert.ts:recertState(dueAt, now, dueSoonDays), so they
-- always agree. Read through parseTrainingSettings / getRefresherDueSoonDays (clamped 1–365,
-- default 14). Seeded here (like training.refresher_sweep_max_per_run) so the value is
-- explicit in app_settings; admin-only RLS on app_settings already governs writes.
insert into public.app_settings (key, value) values
  ('training.refresher_due_soon_days', '14')
on conflict (key) do nothing;
