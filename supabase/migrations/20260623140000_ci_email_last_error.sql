-- Surface Critical Incident email delivery failures so a Resend outage is not invisible.
--
-- NULL  = the most recent incident-email send succeeded, or was skipped because no
--         Resend key is configured (dev/preview). Treated as "OK" by the UI.
-- text  = the most recent send attempt FAILED with this error message. Surfaced as a
--         red "delivery failed" banner on the Last Emailed card (report + quick-look).
--
-- Additive + nullable: existing rows default to NULL (OK). No GRANT needed — the column
-- inherits the table's existing grants.
alter table public.sa_critical_incidents
  add column if not exists last_email_error text;

comment on column public.sa_critical_incidents.last_email_error is
  'Error from the most recent incident-email send attempt; NULL = last send OK (or skipped: no Resend key). Surfaced on the Last Emailed card.';
