\set ON_ERROR_STOP on
-- Throwaway: puts replay SAs ON DUTY NOW (a live Start with no End) so the requests role-smoke can be proven against what production looks like
-- at any moment. Replay databases only: needs the fixtures of sa-corrections-role-smoke-replay-fixtures.sql (employees e104 / e105 with logins
-- f104 / f105; e106 has no login and is never eligible) and refuses anywhere else.
--   psql "$REPLAY_DB_URL" -f scripts/rehearsal/sa-corrections-role-smoke-replay-fixtures.sql
--   psql "$REPLAY_DB_URL" -f scripts/rehearsal/sa-correction-requests-role-smoke-onduty-fixture.sql                  # e105 on duty (default)
--   psql "$REPLAY_DB_URL" -v sas=e104,e105 -f scripts/rehearsal/sa-correction-requests-role-smoke-onduty-fixture.sql  # BOTH eligible SAs on duty
\if :{?sas}
\else
  \set sas e105
\endif
BEGIN;
SELECT set_config('fixture.sas', :'sas', true);   -- psql substitutes :'sas' here (never inside a dollar-quoted body)
DO $guard$
DECLARE n text;
BEGIN
  FOREACH n IN ARRAY string_to_array(current_setting('fixture.sas'), ',') LOOP
    IF n !~ '^e10[0-9]$' OR NOT EXISTS (
         SELECT 1 FROM public.employees
          WHERE id = ('00000000-0000-0000-0000-00000000' || n)::uuid
            AND user_id = ('00000000-0000-0000-0000-00000000f' || substr(n, 2))::uuid) THEN
      RAISE EXCEPTION 'on-duty fixture: the replay fixtures (%/f%) are not loaded; refusing', n, substr(n, 2);
    END IF;
  END LOOP;
END $guard$;
-- owner insert (no JWT): the sa_soundoffs trigger does not check it. DETERMINISTIC timestamp: exactly 1 second after the SA's latest sound-off of
-- ANY kind or live state (so strictly after every earlier End and Start, however recently an earlier run inserted it; no dependence on how long
-- ago that was), or an hour ago when the SA has none. The new Start is therefore always the SA's LATEST live Start with no End after it.
INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
SELECT ('00000000-0000-0000-0000-00000000' || t.n)::uuid, ('00000000-0000-0000-0000-00000000f' || substr(t.n, 2))::uuid,
       'on_duty', 'DS', 'start',
       coalesce((SELECT max(s.submitted_at) FROM public.sa_soundoffs s WHERE s.sa_id = ('00000000-0000-0000-0000-00000000' || t.n)::uuid),
                now() - interval '1 hour') + interval '1 second'
  FROM unnest(string_to_array(current_setting('fixture.sas'), ',')) AS t(n);
-- Assertion BEFORE the commit (and so before any smoke): every listed SA is ON DUTY by the trigger's own open-start predicate
-- (a_sa_soundoff_end_open_start, 20261020100001:135-143): its LATEST live Start has no live End after it. A fixture that is not on duty
-- would make every later "all on duty" run prove the wrong state.
DO $assert$
DECLARE n text;  v_start timestamptz;
BEGIN
  FOREACH n IN ARRAY string_to_array(current_setting('fixture.sas'), ',') LOOP
    SELECT s.submitted_at INTO v_start FROM public.sa_soundoffs s
     WHERE s.sa_id = ('00000000-0000-0000-0000-00000000' || n)::uuid AND s.type = 'start' AND s.deleted_at IS NULL
     ORDER BY s.submitted_at DESC LIMIT 1;
    IF v_start IS NULL OR EXISTS (SELECT 1 FROM public.sa_soundoffs s
                                   WHERE s.sa_id = ('00000000-0000-0000-0000-00000000' || n)::uuid AND s.type = 'end' AND s.deleted_at IS NULL
                                     AND s.submitted_at > v_start) THEN
      RAISE EXCEPTION 'on-duty fixture: % is NOT on duty after the insert (latest live Start %, a live End is later)', n, v_start;
    END IF;
  END LOOP;
END $assert$;
COMMIT;
