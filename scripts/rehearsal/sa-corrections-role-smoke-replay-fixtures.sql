\set ON_ERROR_STOP on
-- scripts/rehearsal/sa-corrections-role-smoke-replay-fixtures.sql
--
-- THROWAWAY fixtures for running sa-corrections-role-smoke.sql on a from-zero REPLAY database (the private
-- `<worktree>.stack` Supabase, `supabase db reset`), which has no users, employees or payroll periods.
-- The smoke itself picks its ids by query and runs UNCHANGED on production; this file only gives a replay
-- database something to find. NEVER run it against production or any shared stack: it refuses unless
-- employees and payroll_periods are both empty, i.e. unless this is a fresh replay.
--
--   psql "$REPLAY_DB_URL" -f scripts/rehearsal/sa-corrections-role-smoke-replay-fixtures.sql
--   psql "$REPLAY_DB_URL" -f scripts/rehearsal/sa-corrections-role-smoke.sql      # expect: ERROR:  DRY-RUN-OK: ...
--
-- Fixtures (all ids fixed so a rerun after `db reset` is identical):
--   f101 admin A        (admin)           unrelated admin-tier login            -> fixture (a)
--   f102 admin B        (admin,dept mgr)  second unrelated admin-tier login     -> donor of fixture (b)
--   f103 admin+SA       (admin,sa)        primary login of employee e103        -> the PRIMARY variant of own_record
--   f104 SA-1 login     (sa)              primary login of employee e104        -> fixture (c) (lowest employee id with a clean window)
--   f105 SA-2 login     (sa)              primary login of employee e105        -> fixture (d)
--   f106 admin C        (admin, inactive) a real INACTIVE admin-tier login           -> row 6b (forbidden)
--   e106 SA-3 (no login)                                                        -> the settled-DMC SA
--   f107 SA free login  (sa)              held by NO employee (one login, one employee: trg_employees_one_holder_per_account)
--                                                                               -> linked to e106 INSIDE the 4a smoke's transaction, so row 7 can file as the settled SA's login;
--                                                                                  the requests smoke links it to the target SA as its "linked login".
--                                       It is deliberately not e106's primary login: with one e106 would become an eligible SA (the on-duty fixture relies on
--                                       e104 / e105 being the only eligible ones), and it joins no employee, so no SA pick (sa_pick, v_other) can choose it.
-- Periods: twin rows for every 1st/16th window May-Sep 2026 (as production). e106 has a SETTLED DMC for 2026-09-16..30.
BEGIN;   -- atomic: a failed guard (or any failed statement) leaves NOTHING behind, even under plain psql -f
DO $guard$
BEGIN
  IF (SELECT count(*) FROM public.employees) > 0 OR (SELECT count(*) FROM public.payroll_periods) > 0 THEN
    RAISE EXCEPTION 'replay fixtures load into an EMPTY replay database only (employees or payroll_periods already has rows)';
  END IF;
END $guard$;

INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-0000-0000-00000000f101', 'smoke-admin-a@example.test'),
  ('00000000-0000-0000-0000-00000000f102', 'smoke-admin-b@example.test'),
  ('00000000-0000-0000-0000-00000000f103', 'smoke-admin-sa@example.test'),
  ('00000000-0000-0000-0000-00000000f104', 'smoke-sa-1@example.test'),
  ('00000000-0000-0000-0000-00000000f105', 'smoke-sa-2@example.test'),
  ('00000000-0000-0000-0000-00000000f106', 'smoke-admin-c@example.test'),
  ('00000000-0000-0000-0000-00000000f107', 'smoke-sa-free@example.test');
-- the new-user trigger created a pending profile for each; make them real
UPDATE public.profiles SET status = 'active', roles = ARRAY['admin']                       WHERE id = '00000000-0000-0000-0000-00000000f101';
UPDATE public.profiles SET status = 'active', roles = ARRAY['admin', 'department_manager'] WHERE id = '00000000-0000-0000-0000-00000000f102';
UPDATE public.profiles SET status = 'active', roles = ARRAY['admin', 'sa']                 WHERE id = '00000000-0000-0000-0000-00000000f103';
UPDATE public.profiles SET status = 'active', roles = ARRAY['sa']                          WHERE id = '00000000-0000-0000-0000-00000000f104';
UPDATE public.profiles SET status = 'active', roles = ARRAY['sa']                          WHERE id = '00000000-0000-0000-0000-00000000f105';
UPDATE public.profiles SET status = 'inactive', roles = ARRAY['admin']                     WHERE id = '00000000-0000-0000-0000-00000000f106';
UPDATE public.profiles SET status = 'active', roles = ARRAY['sa']                          WHERE id = '00000000-0000-0000-0000-00000000f107';

INSERT INTO public.employees (id, employee_type, user_id) VALUES
  ('00000000-0000-0000-0000-00000000e103', 'sa', '00000000-0000-0000-0000-00000000f103'),
  ('00000000-0000-0000-0000-00000000e104', 'sa', '00000000-0000-0000-0000-00000000f104'),
  ('00000000-0000-0000-0000-00000000e105', 'sa', '00000000-0000-0000-0000-00000000f105'),
  ('00000000-0000-0000-0000-00000000e106', 'sa', NULL);

INSERT INTO public.payroll_periods (period_code, start_date, end_date, batch_id)
SELECT 'RP' || to_char(d, 'YYMMDD'), d::date, (CASE WHEN extract(day FROM d) = 1 THEN d + interval '14 days'
                                                    ELSE (date_trunc('month', d) + interval '1 month - 1 day') END)::date,
       (SELECT b.id FROM public.payroll_batches b ORDER BY b.batch_number OFFSET twin - 1 LIMIT 1)   -- twin = two real batches (UNIQUE (batch_id, period_code))
  FROM (SELECT x AS d FROM generate_series(date '2026-05-01', date '2026-09-16', interval '1 day') x
         WHERE extract(day FROM x) IN (1, 16)) s, generate_series(1, 2) twin;

INSERT INTO public.sa_payroll_dmcs (sa_id, payroll_period_id, submitted_at)
SELECT '00000000-0000-0000-0000-00000000e106', (SELECT id FROM public.payroll_periods WHERE start_date = date '2026-09-16' ORDER BY id LIMIT 1), now();

COMMIT;
