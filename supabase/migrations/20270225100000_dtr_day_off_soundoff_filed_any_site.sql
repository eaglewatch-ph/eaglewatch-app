-- v_dtr_noncompliance_incidents (security_invoker): the missed_day_off_soundoff arm LEFT JOINs guard_soundoffs, which a non-admin
-- viewer reads only at their own / covered detachments (guard_soundoffs "read own or higher", 20261201100100). A guard who files the
-- day-off sound-off at another store than the one holding the DTR day_off cell therefore showed as "missed" to the SA of the cell's store,
-- although the sound-off exists. The view now also asks public.dtr_day_off_soundoff_filed(d.id), a yes/no answered with the definer's
-- rights, and keeps the cheap LEFT JOIN first. The call sits inside CASE WHEN s.id IS NULL THEN NOT f(d.id) ELSE false END: a bare
-- "AND NOT f(d.id)" references only d, so the planner may push it below the join and call the DEFINER function for every readable
-- day-off cell; the CASE reads s.id, so it is evaluated after the join and the function runs only for a cell with no visible match.
--
-- public.dtr_day_off_soundoff_filed(p_dtr_entry_id): true only when
--   (0) the row is a day_off cell (the view asks only about those; any other status answers false, so the function cannot be used to
--       learn about other sites' day-off sound-offs through a readable present / absent / leave cell),
--   (a) the caller can read that DTR row (the same predicate as the dtr_entries SELECT policy "dtr: sa and above can read"; the
--       coverage-window arm is viewer_covers(), the scalar form of the policy's window arrays), and
--   (b) a live (deleted_at IS NULL) guard_soundoffs row of type 'day_off' exists for the row's guard whose Manila date of submitted_at
--       equals work_date, at ANY site.
-- Otherwise false (never NULL). Leak analysis: the function reveals one boolean, never the other site's row, and only for a DTR row
-- the caller can already read, so it adds no information they could not get by asking the DTR owner. With no auth.uid() (service role,
-- postgres) it is false: those callers bypass RLS, so the LEFT JOIN already sees every sound-off. EXECUTE is for authenticated (the
-- invoker view runs it as the viewer) and service_role; PUBLIC and anon are revoked.
--
-- The view is edited in place from its LIVE text (pg_get_viewdef), as 20270223100100 does: pg_get_viewdef lays the WHERE terms out on
-- lines, so the anchor is matched whitespace-tolerantly and must hit exactly once. Idempotent: a second run finds the function call in the
-- view and does nothing. security_invoker is re-stated; CREATE OR REPLACE VIEW keeps the grants.
--
-- Rollback (view first, then the function):
--   edit the live view text so the day-off arm's WHERE reads "d.status = 'day_off'::text AND s.id IS NULL" again, e.g.
--     regexp_replace(pg_get_viewdef('public.v_dtr_noncompliance_incidents'::regclass, true),
--       '\s+AND CASE\s+WHEN s\.id IS NULL THEN NOT (public\.)?dtr_day_off_soundoff_filed\(d\.id\)\s+ELSE false\s+END', '')
--   (whitespace-tolerant: pg_get_viewdef lays the CASE out on lines; check it hits exactly once), then CREATE OR REPLACE VIEW public.v_dtr_noncompliance_incidents WITH (security_invoker = true) AS <result>;
--   drop function if exists public.dtr_day_off_soundoff_filed(uuid);

create or replace function public.dtr_day_off_soundoff_filed(p_dtr_entry_id uuid)
returns boolean
language sql stable security definer set search_path = ''
as $fn$
  select coalesce((
    select exists (
             select 1
               from public.guard_soundoffs s
              where s.guard_id = d.guard_id
                and s.type = 'day_off'
                and s.deleted_at is null
                and (s.submitted_at at time zone 'Asia/Manila')::date = d.work_date)
      from public.dtr_entries d
     where d.id = p_dtr_entry_id
       and d.status = 'day_off'
       and (select public.is_active_user())
       and (
         d.guard_id = any ((select public.viewer_employee_ids())::uuid[])
         or (select public.is_admin_tier())
         or d.detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
         or (d.detachment_id is null and d.store_id = any ((select public.viewer_scope_store_ids())::uuid[]))
         or (d.detachment_id is not null and (select public.viewer_covers(d.detachment_id, d.work_date)))
       )
  ), false)
$fn$;
revoke execute on function public.dtr_day_off_soundoff_filed(uuid) from public, anon;
grant execute on function public.dtr_day_off_soundoff_filed(uuid) to authenticated, service_role;

DO $mig$
DECLARE
  v_anchor  constant text := 'd\.status = ''day_off''::text\s+AND s\.id IS NULL';
  v_new     constant text := 'd.status = ''day_off''::text AND s.id IS NULL AND CASE WHEN s.id IS NULL THEN NOT public.dtr_day_off_soundoff_filed(d.id) ELSE false END';
  v_case    constant text := 'CASE WHEN s\.id IS NULL THEN NOT (public\.)?dtr_day_off_soundoff_filed\(d\.id\) ELSE false END';
  v_def     text;
  v_out     text;
  v_hits    int;
  problems  text[] := ARRAY[]::text[];
BEGIN
  v_def := pg_get_viewdef('public.v_dtr_noncompliance_incidents'::regclass, true);

  IF position('dtr_day_off_soundoff_filed' IN v_def) > 0 THEN
    RAISE NOTICE 'v_dtr_noncompliance_incidents already asks dtr_day_off_soundoff_filed; nothing to do';
    RETURN;
  END IF;

  v_hits := (SELECT count(*) FROM regexp_matches(v_def, v_anchor, 'g'));
  IF v_hits <> 1 THEN
    RAISE EXCEPTION 'v_dtr_noncompliance_incidents: expected the day-off arm anchor "%" exactly once, found % times; regenerate this migration from the live view text',
      v_anchor, v_hits;
  END IF;

  v_out := rtrim(regexp_replace(v_def, v_anchor, v_new));
  v_out := regexp_replace(v_out, ';\s*$', '');

  EXECUTE 'CREATE OR REPLACE VIEW public.v_dtr_noncompliance_incidents WITH (security_invoker = true) AS ' || v_out;

  -- postconditions
  IF NOT coalesce((SELECT c.reloptions @> ARRAY['security_invoker=true']
                     FROM pg_class c WHERE c.oid = 'public.v_dtr_noncompliance_incidents'::regclass), false) THEN
    problems := problems || format('%s lost security_invoker=true', 'v_dtr_noncompliance_incidents');
  END IF;
  v_def := pg_get_viewdef('public.v_dtr_noncompliance_incidents'::regclass, true);
  -- pg_get_viewdef lays the CASE out on lines: compare with whitespace collapsed
  IF regexp_replace(v_def, '\s+', ' ', 'g') !~ v_case THEN
    problems := problems || format('the CASE WHEN s.id IS NULL THEN NOT dtr_day_off_soundoff_filed(d.id) term is not in the view');
  END IF;
  IF (length(v_def) - length(replace(v_def, 'dtr_day_off_soundoff_filed', ''))) / length('dtr_day_off_soundoff_filed') <> 1 THEN
    problems := problems || format('dtr_day_off_soundoff_filed appears other than exactly once in the view');
  END IF;
  IF has_function_privilege('anon', 'public.dtr_day_off_soundoff_filed(uuid)', 'EXECUTE') THEN
    problems := problems || format('anon can EXECUTE dtr_day_off_soundoff_filed');
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.dtr_day_off_soundoff_filed(uuid)', 'EXECUTE') THEN
    problems := problems || format('authenticated cannot EXECUTE dtr_day_off_soundoff_filed');
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'v_dtr_noncompliance_incidents any-site day-off fix did not take effect: %', array_to_string(problems, '; ');
  END IF;
END
$mig$;
