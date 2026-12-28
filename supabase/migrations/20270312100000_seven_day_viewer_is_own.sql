-- 7th-Day Duty (#434): the pages learn "is this the viewer's own?" from the database.
--
-- WHY. The screens matched login ids. The decision functions match the person (seven_day_identity_conflict).
-- So a request filed from a second linked login looked selectable, and deciding it was refused (P0403).
-- Screens and decisions now follow that one helper, which stays private.
--
--   seven_day_viewer_is_submitter(submission)  true when the CALLER is the person who filed it (null when there is no such row).
--   seven_day_viewer_is_decider(decision)      true when the CALLER is the person who made it (null when there is no such row).
--   seven_day_submission_json / seven_day_decision_json: the same bodies as 20270221100400 plus the key viewer_is_submitter / viewer_is_decider; still INVOKER, so RLS decides the rows.
--
-- The two new functions are SECURITY DEFINER (they reach the private helper and the stored employee set). All they reveal is whether the caller is that person. A call with no login
-- (service role) answers true, as the helper does ("cannot prove a different person"); no service-role code reads these pages.
--
-- BACKOUT: restore the bodies of seven_day_submission_json and seven_day_decision_json from 20270221100400 FIRST, then drop seven_day_viewer_is_submitter(uuid) and
-- seven_day_viewer_is_decider(uuid). The app falls back to comparing logins when the keys are absent.

-- 1. the two flags
create or replace function public.seven_day_viewer_is_submitter(p_submission_id uuid)
returns boolean
language sql stable security definer set search_path = ''
as $fn$
  select public.seven_day_identity_conflict(s.submitted_by_login, s.submitted_by_employee_set)
    from public.seven_day_submissions s where s.id = p_submission_id
$fn$;
revoke all on function public.seven_day_viewer_is_submitter(uuid) from public, anon;
grant execute on function public.seven_day_viewer_is_submitter(uuid) to authenticated, service_role;

create or replace function public.seven_day_viewer_is_decider(p_decision_id uuid)
returns boolean
language sql stable security definer set search_path = ''
as $fn$
  select public.seven_day_identity_conflict(x.decided_by_login, x.decided_by_employee_set)
    from public.seven_day_decisions x where x.id = p_decision_id
$fn$;
revoke all on function public.seven_day_viewer_is_decider(uuid) from public, anon;
grant execute on function public.seven_day_viewer_is_decider(uuid) to authenticated, service_role;

-- 2. the page's submission / decision objects carry them
create or replace function public.seven_day_submission_json(p_id uuid)
returns jsonb
language sql stable security invoker set search_path = ''
as $fn$
  select jsonb_build_object('id', s.id, 'reason_preset', s.reason_preset, 'reason_text', s.reason_text, 'submitted_by_login', s.submitted_by_login,
                            'submitted_by_employee', s.submitted_by_employee, 'on_behalf', s.on_behalf, 'created_at', s.created_at,
                            'viewer_is_submitter', public.seven_day_viewer_is_submitter(s.id))
    from public.seven_day_submissions s where s.id = p_id
$fn$;
revoke all on function public.seven_day_submission_json(uuid) from public, anon;
grant execute on function public.seven_day_submission_json(uuid) to authenticated, service_role;

create or replace function public.seven_day_decision_json(p_id uuid)
returns jsonb
language sql stable security invoker set search_path = ''
as $fn$
  select jsonb_build_object('id', x.id, 'submission_id', x.submission_id, 'outcome', x.outcome, 'note', x.note, 'decided_by_login', x.decided_by_login,
                            'decided_by_employee', x.decided_by_employee, 'created_at', x.created_at,
                            'viewer_is_decider', public.seven_day_viewer_is_decider(x.id))
    from public.seven_day_decisions x where x.id = p_id
$fn$;
revoke all on function public.seven_day_decision_json(uuid) from public, anon;
grant execute on function public.seven_day_decision_json(uuid) to authenticated, service_role;

-- 3. postcondition: grants, DEFINER / INVOKER and the pinned search_path of the four
do $$
declare
  problems text[] := '{}';
  r record;
begin
  for r in
    select p.oid, p.proname, p.prosecdef, p.proconfig, p.proacl, p.proowner, (p.proname like 'seven\_day\_viewer\_%') as want_definer
      from pg_catalog.pg_proc p
     where p.oid in ('public.seven_day_viewer_is_submitter(uuid)'::regprocedure, 'public.seven_day_viewer_is_decider(uuid)'::regprocedure,
                     'public.seven_day_submission_json(uuid)'::regprocedure, 'public.seven_day_decision_json(uuid)'::regprocedure)
  loop
    if r.prosecdef is distinct from r.want_definer then
      problems := problems || format('%s should be SECURITY %s', r.proname, case when r.want_definer then 'DEFINER' else 'INVOKER' end);
    end if;
    if r.proconfig is null or not ('search_path=""' = any (r.proconfig)) then
      problems := problems || format('%s does not pin search_path to empty', r.proname);
    end if;
    if exists (select 1 from aclexplode(coalesce(r.proacl, acldefault('f', r.proowner))) a where a.grantee = 0)
       or has_function_privilege('anon', r.oid, 'EXECUTE') then
      problems := problems || format('anon or PUBLIC can execute %s', r.proname);
    end if;
    if not has_function_privilege('authenticated', r.oid, 'EXECUTE') or not has_function_privilege('service_role', r.oid, 'EXECUTE') then
      problems := problems || format('authenticated or service_role cannot execute %s', r.proname);
    end if;
  end loop;
  if cardinality(problems) > 0 then
    raise exception '% seven_day_viewer_is_own problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  end if;
end $$;
