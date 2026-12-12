-- 20260827180000_ias_records_rls_hardening_v2.sql
--
-- ias_records carries the most sensitive rows in the app: the narrative, the
-- offense, the action taken, suspension days, RTB date, ask-to-resign, and the
-- Discipline Officer's signature. Its RLS was written in the RBTD overhaul
-- (20260526120001) and has three PERMISSIVE `{public}` policies that predate
-- every gate the app has grown since. All three were verified live by RLS
-- impersonation before this migration was written (`set local role
-- authenticated` + `set local request.jwt.claims`), each with a positive
-- control on the same session so a zero row-count could not be mistaken for a
-- denial.
--
-- 1. SELECT — `ias_records_select` is `{public}` with no role check at all:
--
--        exists (select 1 from guard_movement_reports gmr
--                 where gmr.id = ias_records.parent_movement_id)
--
--    20260526121000 documented this as safe because "Postgres applies RLS to
--    subqueries by default … tightening here would be redundant." The premise
--    is true and the conclusion does not follow: `gmv: read scoped` admits the
--    movement's submitter AND any supervisor at that detachment, so the policy
--    hands every supervisor the full Section C of every IAS filed against a
--    movement at their sites. Live check: supervisor [name removed]  sees 4
--    guard_movement_reports, so 4 IAS records the moment RBTD files any.
--
--    This is also why the audit that preceded the accounting sweep
--    (20260827150000) read "guard sees 0 ias_records" as proof of denial. It
--    was not — the one IAS row in the table happens to be parentless, so the
--    EXISTS is false for everybody. The data hid the policy. The sweep then
--    narrowed `ias_records_select_admin` (dropped `accounting`, added
--    is_active_user) while this wide-open sibling OR'd straight past it.
--
--    Dropped outright rather than narrowed. Every reader of a parent-linked
--    IAS row in the repo sits on an admin-gated surface, and the one that
--    reads by client-supplied id (getIasRecord) carries requireDisciplineViewer()
--    in its own right. `ias_records_select_admin` becomes the only SELECT path.
--
-- 2. INSERT — `{public}`, `with check (filed_by = auth.uid())`. No role check,
--    so any authenticated session could file an IAS naming any employee.
--    Proven, then rolled back: a plain guard (roles=['guard']) inserted a row
--    with action_taken='dismissal' and 30 days suspension against another
--    employee. Now requires admin/discipline_officer + is_active_user, keeping
--    `filed_by = auth.uid()` for provenance. Both anon-client filers stay
--    inside it — saveIasRecord (admin + deployment section) and
--    createIASFromBioViolation (admin + manhour section); the escalation paths
--    in single-post-recon / arrival-soundoffs use the service-role client and
--    bypass RLS entirely either way.
--
-- 3. UPDATE — `{public}`, `filed_by = auth.uid()` in both USING and WITH CHECK.
--    Too loose in one direction and too tight in the other, and the tight half
--    is a live bug: a Discipline Officer signing Section C on an IAS filed by
--    a DIFFERENT admin is denied. saveIasRecord writes through the cookie
--    client, so the UPDATE matches zero rows, supabase-js reports no error,
--    and the action returns { ok: true } over a write that never happened.
--    Verified: admin [name removed] (classifications deployment+discipline,
--    is_active_user true, CAN select the row, sees 163 biometric_violations as
--    a positive control) updated 0 rows setting action_taken on the IAS filed
--    by a different admin. The filer restriction is therefore dropped and replaced by
--    the same admin/discipline audience as SELECT — which is a widening only
--    on paper: lib/ias/correction-actions.ts already performs exactly these
--    edits through the service-role client behind requireDisciplineEditor(),
--    so the app has always permitted them; RLS was accidentally stricter than
--    the app and silently ate the writes that went the other way.
--
-- `ias_records_no_delete` (`for delete using (false)`) is left exactly as it
-- is. It denies every role including `{public}`, so restating it `TO
-- authenticated` would change nothing and only add churn to an append-only
-- guarantee that is already correct.
--
-- The audience predicate below mirrors the shape the accounting sweep
-- standardised on: `(select is_active_user())` first so a deactivated account
-- holding a live JWT is denied at the DB, then a scalar-subquery EXISTS on
-- profiles.roles (wrapped in `(select …)` so the planner runs it once per
-- statement rather than once per row).

begin;

-- 1. SELECT ------------------------------------------------------------------
drop policy if exists ias_records_select on public.ias_records;

comment on policy ias_records_select_admin on public.ias_records is
  'The ONLY SELECT path on ias_records: active admin or discipline_officer. '
  'The former sibling ias_records_select (public, parent-movement EXISTS) was '
  'dropped in 20260827180000 — it inherited guard_movement_reports RLS, which '
  'admits supervisors, so it exposed Section C to every supervisor at the '
  'detachment.';

-- 2. INSERT ------------------------------------------------------------------
drop policy if exists ias_records_insert on public.ias_records;

create policy ias_records_insert on public.ias_records
  for insert to authenticated
  with check (
    (select public.is_active_user())
    and filed_by = (select auth.uid())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid())
        and p.roles && array['admin', 'discipline_officer']::text[]
    ))
  );

comment on policy ias_records_insert on public.ias_records is
  'Active admin or discipline_officer may file an IAS, and only in their own '
  'name (filed_by = auth.uid(), kept for provenance). Before 20260827180000 '
  'this was a public policy whose only predicate was the filed_by check, so '
  'any signed-in account could file a record against any employee.';

-- 3. UPDATE ------------------------------------------------------------------
drop policy if exists ias_records_update on public.ias_records;

create policy ias_records_update on public.ias_records
  for update to authenticated
  using (
    (select public.is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid())
        and p.roles && array['admin', 'discipline_officer']::text[]
    ))
  )
  with check (
    (select public.is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid())
        and p.roles && array['admin', 'discipline_officer']::text[]
    ))
  );

comment on policy ias_records_update on public.ias_records is
  'Active admin or discipline_officer may amend any IAS — deliberately NOT '
  'restricted to the filer, so a Discipline Officer can sign Section C on a '
  'record another admin filed. The acknowledgment-freeze (parent RBTD '
  'acknowledged => refuse) and the Section C classification gate both live in '
  'saveIasRecord; this policy is the role floor beneath them, not a '
  'replacement for either.';

-- Structural verification. Catalog-only — identical in every environment,
-- prod and a from-zero e2e replay alike, so there is no prod-keyed row count
-- here to no-op against.
-- replay-ok: asserts on pg_policy, not on production data; nothing to skip.
do $$
declare v_select int; v_public int;
begin
  select count(*) into v_select
    from pg_policy where polrelid = 'public.ias_records'::regclass and polcmd = 'r';
  if v_select <> 1 then
    raise exception 'ias_records should have exactly 1 SELECT policy, found %', v_select;
  end if;

  -- polroles = {0} is the catalog spelling of TO public.
  select count(*) into v_public
    from pg_policy
   where polrelid = 'public.ias_records'::regclass
     and polroles = '{0}'::oid[]
     and polname <> 'ias_records_no_delete';
  if v_public <> 0 then
    raise exception 'ias_records still has % writable/readable public policy(ies)', v_public;
  end if;

  raise notice 'ias_records RLS hardened: 1 SELECT policy, 0 public read/write policies';
end $$;

commit;
