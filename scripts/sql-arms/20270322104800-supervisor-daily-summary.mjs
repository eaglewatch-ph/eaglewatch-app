// scripts/sql-arms/20270322104800-supervisor-daily-summary.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// The morning summary's replace function and the deadline sweeper's two new rules, against the migration file itself.
import { readFileSync } from 'node:fs'

const MIGRATION = readFileSync('supabase/migrations/20270322104800_supervisor_daily_summary.sql', 'utf8')
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const fixture = `
CREATE TABLE public.notification_registry (source text, key text, label text, description text, topic text, severity text,
  action_required boolean, enabled boolean, channels text[], mandatory boolean, audience jsonb, route_via_registry boolean,
  added_on date, PRIMARY KEY (source, key));
CREATE TABLE public.detachments (id uuid PRIMARY KEY, is_dar_enabled boolean, status text, dar_submit_deadline_minutes int, dar_enabled_at timestamptz);
CREATE TABLE public.detachment_posts (detachment_id uuid, is_active boolean, created_at timestamptz);
CREATE TABLE public.dar_entries (detachment_id uuid, work_date date, draft_or_submitted text, escalation_fired_at timestamptz);
CREATE TABLE public.dar_escalations (detachment_id uuid, work_date date, fired_at timestamptz, PRIMARY KEY (detachment_id, work_date));
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[]);
CREATE TABLE public.detachment_supervisors (detachment_id uuid, employee_id uuid);
CREATE TABLE public.dar_supervisor_coverage (detachment_id uuid, covering_employee_id uuid, revoked_at timestamptz, covering_from date, covering_until date);
CREATE TABLE public.supervisor_notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipient_user_id uuid NOT NULL, kind text NOT NULL,
  priority text NOT NULL DEFAULT 'medium', detachment_id uuid, title text NOT NULL, body text NOT NULL, payload jsonb NOT NULL DEFAULT '{}',
  read_at timestamptz, dismissed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX idx_supervisor_notifs_dar_deadline_dedup ON public.supervisor_notifications
  (recipient_user_id, kind, (payload->>'detachment_id'), (payload->>'work_date')) WHERE kind = 'dar.deadline_missed';
CREATE FUNCTION public.dar_deadline_ts(uuid, date) RETURNS timestamptz LANGUAGE sql STABLE AS $f$ SELECT ($2::timestamp AT TIME ZONE 'Asia/Manila') $f$;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.supervisor_notifications TO service_role;
-- site 1 has filed, site 2 never has
INSERT INTO public.detachments VALUES ('${id(1)}', true, 'operational', 60, now() - interval '30 days'),
                                      ('${id(2)}', true, 'operational', 60, now() - interval '30 days');
INSERT INTO public.detachment_posts VALUES ('${id(1)}', true, now() - interval '30 days'), ('${id(2)}', true, now() - interval '30 days');
INSERT INTO public.dar_entries VALUES ('${id(1)}', (now() AT TIME ZONE 'Asia/Manila')::date - 10, 'submitted', NULL);
INSERT INTO public.employees VALUES ('${id(9)}', '${id(90)}', NULL);
INSERT INTO public.detachment_supervisors VALUES ('${id(1)}', '${id(9)}'), ('${id(2)}', '${id(9)}');
`

const rows = (...users) => JSON.stringify(users.map((u) => ({ recipient_user_id: id(u), detachment_id: null, title: 't', body: 'b', payload: {} })))
const replace = (date, ...users) => `SELECT public.replace_supervisor_daily_summary('${date}', '${rows(...users)}'::jsonb);`
const expect = (cond, label) => `DO $c$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION 'CHECK FAILED: ${label}'; END IF; END $c$;`
const unread = (u) => `(SELECT count(*) FROM public.supervisor_notifications WHERE recipient_user_id = '${id(u)}' AND kind = 'portal.daily_summary' AND read_at IS NULL)`

export default {
  name: 'supervisor daily summary',
  fixture,
  payload: MIGRATION,
  arms: [
    {
      name: 'replace leaves one unread; a read one is not repeated; a stale unread one goes',
      expect: 'pass',
      check: [
        replace('2027-03-01', 90, 91), replace('2027-03-02', 90),
        expect(`${unread(90)} = 1`, 'one unread summary'),
        expect(`${unread(91)} = 0`, 'stale unread removed'),
        `UPDATE public.supervisor_notifications SET read_at = now() WHERE recipient_user_id = '${id(90)}';`,
        replace('2027-03-02', 90),
        expect(`(SELECT count(*) FROM public.supervisor_notifications WHERE recipient_user_id = '${id(90)}') = 1`, 'read today not repeated'),
      ].join('\n'),
    },
    {
      name: 'authenticated and anon are refused, service_role is allowed',
      expect: 'pass',
      check: [
        expect(`NOT has_function_privilege('authenticated', 'public.replace_supervisor_daily_summary(date, jsonb)', 'execute')`, 'authenticated refused'),
        expect(`NOT has_function_privilege('anon', 'public.replace_supervisor_daily_summary(date, jsonb)', 'execute')`, 'anon refused'),
        'SET ROLE service_role;', replace('2027-03-01', 90), 'RESET ROLE;',
        expect(`${unread(90)} = 1`, 'service_role wrote the row'),
      ].join('\n'),
    },
    {
      name: 'sweeper: never-started site skipped, filing site stamped, no notice while the summary is on',
      expect: 'pass',
      check: [
        'SELECT public.cron_dar_check_deadlines();',
        expect(`EXISTS (SELECT 1 FROM public.dar_escalations WHERE detachment_id = '${id(1)}')`, 'filing site stamped'),
        expect(`NOT EXISTS (SELECT 1 FROM public.dar_escalations WHERE detachment_id = '${id(2)}')`, 'never-started site skipped'),
        expect(`NOT EXISTS (SELECT 1 FROM public.supervisor_notifications WHERE kind = 'dar.deadline_missed')`, 'no notice while summary on'),
      ].join('\n'),
    },
    {
      name: 'sweeper: the notice is written when the summary is off',
      expect: 'pass',
      check: [
        `UPDATE public.notification_registry SET enabled = false WHERE key = 'portal.daily_summary';`,
        'SELECT public.cron_dar_check_deadlines();',
        expect(`EXISTS (SELECT 1 FROM public.supervisor_notifications WHERE kind = 'dar.deadline_missed' AND detachment_id = '${id(1)}')`, 'notice written'),
      ].join('\n'),
    },
    {
      // The morning run sends no summary for this row, so the sweeper must not hold its notice back.
      name: 'sweeper: the notice is written when the summary is on default recipients',
      expect: 'pass',
      check: [
        `UPDATE public.notification_registry SET route_via_registry = false WHERE key = 'portal.daily_summary';`,
        'SELECT public.cron_dar_check_deadlines();',
        expect(`EXISTS (SELECT 1 FROM public.supervisor_notifications WHERE kind = 'dar.deadline_missed' AND detachment_id = '${id(1)}')`, 'notice written'),
      ].join('\n'),
    },
    {
      name: 'sweeper: a first filing today stamps nothing before it; a day missed after the first filing is stamped',
      expect: 'pass',
      check: [
        `INSERT INTO public.detachments VALUES ('${id(3)}', true, 'operational', 60, now() - interval '30 days'),
                                               ('${id(4)}', true, 'operational', 60, now() - interval '30 days');`,
        `INSERT INTO public.detachment_posts VALUES ('${id(3)}', true, now() - interval '30 days'), ('${id(4)}', true, now() - interval '30 days');`,
        `INSERT INTO public.dar_entries VALUES ('${id(3)}', (now() AT TIME ZONE 'Asia/Manila')::date, 'submitted', NULL),
                                               ('${id(4)}', (now() AT TIME ZONE 'Asia/Manila')::date - 2, 'submitted', NULL);`,
        'SELECT public.cron_dar_check_deadlines();',
        expect(`NOT EXISTS (SELECT 1 FROM public.dar_escalations WHERE detachment_id = '${id(3)}')`, 'nothing before the first filing'),
        expect(`EXISTS (SELECT 1 FROM public.dar_escalations WHERE detachment_id = '${id(4)}' AND work_date = (now() AT TIME ZONE 'Asia/Manila')::date - 1)`, 'later missed day stamped'),
      ].join('\n'),
    },
  ],
}
