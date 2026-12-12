-- DDO automation polish: seed the global email-pause switch (off) and the
-- post-cutoff second-reminder day (0 = disabled). app_settings only — no new
-- table, no GRANT/RLS (inherits app_settings policies). The reminder cursor
-- ('ddo.overdue_digest.last_reminder_date') is NOT seeded — the cron upserts it.
INSERT INTO app_settings (key, value) VALUES
  ('ddo_email_paused', 'false'),
  ('ddo_reminder_day', '0')
ON CONFLICT (key) DO NOTHING;
