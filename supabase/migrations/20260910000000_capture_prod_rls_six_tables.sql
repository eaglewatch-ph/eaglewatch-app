-- Capture production's RLS for six tables the repo could not reproduce.
--
-- ---------------------------------------------------------------------------
-- WHAT THIS FIXES
-- ---------------------------------------------------------------------------
-- `npm run verify:relation-grants` (scripts/check-relation-grants.mjs, shipped by
-- PR #1093) found on its first run that six tables replay from zero with RLS
-- **OFF** and ZERO policies, while production has RLS **ON** with 23 policies
-- between them. Both `anon` and `authenticated` hold the full arwdDxtm bundle on
-- all six, so on any from-zero stack every row of them is readable with the anon
-- key that ships in the browser bundle.
--
--   payroll_periods · idof_entries · temp_out_guards
--   branch_guard_slots · guard_slot_history · notification_settings
--
-- All six are the out-of-band tables `000_bootstrap_out_of_band.sql` recreates
-- for replay: they were made by hand in the Supabase SQL editor before this
-- project had migration discipline, and so was their RLS. That bootstrap file
-- says in its own header that it leaves RLS disabled because "later migrations
-- that ENABLE RLS + add policies (branch_guard_slots, guard_slot_history) still
-- apply on top". No such migration exists. Measured: not one migration in the
-- history contains `ENABLE ROW LEVEL SECURITY` for any of the six, with
-- `dar_entries` as the positive control returning one.
--
-- 🚨 FOUR OF THE 23 POLICIES *DO* EXIST IN THE REPO, INERT AND DRIFTED, and an
-- earlier grep for `create policy .* on <table>` on a single line missed them
-- because they are written across two lines. `20260513006000` →
-- `20260514000001` → `20260514003001` each recreate the Security-Assistant write
-- policies `branch_guard_slots_sa_insert` / `_sa_update` / `_sa_delete` and
-- `guard_slot_history_sa_insert`. Two things were wrong with them:
--   * INERT — RLS is off on both tables, so Postgres never consulted them. The
--     three successive refinements of a scope predicate have never once run.
--   * DRIFTED — production's copies are each `(select is_active_user()) AND
--     <the repo's EXISTS(...)>`; the repo's copies have no is_active_user()
--     conjunct at all. Production tightened them out of band afterwards. Replayed
--     as written, they would let a SUSPENDED Security Assistant write branch
--     guard slots, which production has not allowed for months.
-- So this migration does not merely add 19 policies: it also repairs those four
-- to production's actual text. That is why every policy below is written
-- `DROP POLICY IF EXISTS` + `CREATE POLICY` rather than a create-if-absent — the
-- point is to make the catalog match production, not to leave whichever version
-- happened to land first.
--
-- 🚨 THE POINT: this is invisible from production. The same catalog query run
-- against prod reports zero rls-off findings, which is why the earlier grant
-- sweep recorded the class as clean. Only a from-zero rebuild surfaces it — i.e.
-- exactly the 2026-10-30 Supabase cutover path, and every fresh local stack and
-- CI database in between.
--
-- ---------------------------------------------------------------------------
-- WHERE THESE BODIES CAME FROM, AND HOW THAT IS PROVEN
-- ---------------------------------------------------------------------------
-- Every policy below was transcribed from production's live catalog on
-- 2026-09-10 via `pg_get_expr(polqual|polwithcheck, polrelid)` — not from any
-- migration, because none exists, and not from reading the app. The postcondition
-- at the foot of this file re-derives the same fingerprint from the catalog this
-- migration just wrote and compares it, in BOTH directions, against production's:
--
--   table|policy|cmd|roles|permissive|md5(USING || '##' || WITH CHECK)
--
-- so a transcription that is merely equivalent — a reordered AND, a dropped
-- `(select ...)` wrapper that changes the InitPlan, a `TO authenticated` that
-- silently became PUBLIC — is red at replay time, not discovered later on prod.
-- Prod and the local stack are both PostgreSQL 17, so the deparse is comparable.
--
-- ---------------------------------------------------------------------------
-- WHAT THIS DOES *NOT* DO
-- ---------------------------------------------------------------------------
-- It does not revoke anything. Five of the six tables carry only
-- `TO authenticated` policies, so once RLS is on they join the 171-strong
-- `deny-all-table-granted` class the relation-grant baseline already tracks as
-- GROUP A: `anon` keeps a grant that now admits no rows. That is a strict
-- improvement over today's replay state (RLS off, every row readable), it is
-- exactly production's current posture, and closing it is the bulk
-- `REVOKE ALL ... FROM anon` sweep across all 176 tables — an owner-reviewed
-- change of its own. `notification_settings` is the exception: its single policy
-- is `TO PUBLIC`, so anon is named by a policy and it leaves the findings
-- entirely. Net effect on the baseline: GROUP B (12 entries) goes to zero and
-- GROUP A gains 5, which is why prod measures 176 tables in that class where a
-- from-zero replay measured 171. The two now agree.
--
-- Nor does it fix the gaps production itself has. `guard_slot_history` has no
-- UPDATE and no DELETE policy at all, so an authenticated caller's update or
-- delete there silently affects zero rows. That is production's behaviour today;
-- reproducing it faithfully is this migration's whole job, and changing it is a
-- separate, deliberate decision.
--
-- ---------------------------------------------------------------------------
-- APPLYING THIS TO PRODUCTION IS A NO-OP
-- ---------------------------------------------------------------------------
-- `ENABLE ROW LEVEL SECURITY` on a table that already has it changes nothing, and
-- each policy is dropped and recreated with the identical definition. The DDL
-- takes an ACCESS EXCLUSIVE lock for the length of the transaction, so no
-- concurrent reader observes the window in which a policy is absent. The
-- behavioural risk of this change is entirely on the replay/CI/E2E side, where
-- these tables have been RLS-off in every database that has ever existed.

-- ---------------------------------------------------------------------------
-- payroll_periods — read: any active user. write: admin only.
-- ---------------------------------------------------------------------------
alter table public.payroll_periods enable row level security;

drop policy if exists payroll_periods_read on public.payroll_periods;
create policy payroll_periods_read on public.payroll_periods
  for select to authenticated
  using ((select is_active_user()) and true);

drop policy if exists payroll_periods_admin_insert on public.payroll_periods;
create policy payroll_periods_admin_insert on public.payroll_periods
  for insert to authenticated
  with check (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

drop policy if exists payroll_periods_admin_update on public.payroll_periods;
create policy payroll_periods_admin_update on public.payroll_periods
  for update to authenticated
  using (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  )
  with check (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

drop policy if exists payroll_periods_admin_delete on public.payroll_periods;
create policy payroll_periods_admin_delete on public.payroll_periods
  for delete to authenticated
  using (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

-- ---------------------------------------------------------------------------
-- idof_entries — read: any active user. write: admin only.
-- ---------------------------------------------------------------------------
alter table public.idof_entries enable row level security;

drop policy if exists idof_read_all on public.idof_entries;
create policy idof_read_all on public.idof_entries
  for select to authenticated
  using ((select is_active_user()) and true);

drop policy if exists idof_admin_insert on public.idof_entries;
create policy idof_admin_insert on public.idof_entries
  for insert to authenticated
  with check (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

drop policy if exists idof_admin_update on public.idof_entries;
create policy idof_admin_update on public.idof_entries
  for update to authenticated
  using (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  )
  with check (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

drop policy if exists idof_admin_delete on public.idof_entries;
create policy idof_admin_delete on public.idof_entries
  for delete to authenticated
  using (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

-- ---------------------------------------------------------------------------
-- temp_out_guards — read: any active user. write: admin only.
-- ---------------------------------------------------------------------------
alter table public.temp_out_guards enable row level security;

drop policy if exists temp_out_read on public.temp_out_guards;
create policy temp_out_read on public.temp_out_guards
  for select to authenticated
  using ((select is_active_user()) and true);

drop policy if exists temp_out_admin_insert on public.temp_out_guards;
create policy temp_out_admin_insert on public.temp_out_guards
  for insert to authenticated
  with check (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

drop policy if exists temp_out_admin_update on public.temp_out_guards;
create policy temp_out_admin_update on public.temp_out_guards
  for update to authenticated
  using (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  )
  with check (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

drop policy if exists temp_out_admin_delete on public.temp_out_guards;
create policy temp_out_admin_delete on public.temp_out_guards
  for delete to authenticated
  using (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

-- ---------------------------------------------------------------------------
-- branch_guard_slots — read: any active user. write: admin OR a Security
-- Assistant assigned to a detachment under the SAME CLIENT as the target row.
-- The SA arm is a second PERMISSIVE policy per verb, so the two are OR'd.
-- ---------------------------------------------------------------------------
alter table public.branch_guard_slots enable row level security;

drop policy if exists branch_guard_slots_read on public.branch_guard_slots;
create policy branch_guard_slots_read on public.branch_guard_slots
  for select to authenticated
  using ((select is_active_user()) and true);

drop policy if exists branch_guard_slots_admin_insert on public.branch_guard_slots;
create policy branch_guard_slots_admin_insert on public.branch_guard_slots
  for insert to authenticated
  with check (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

drop policy if exists branch_guard_slots_admin_update on public.branch_guard_slots;
create policy branch_guard_slots_admin_update on public.branch_guard_slots
  for update to authenticated
  using (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  )
  with check (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

drop policy if exists branch_guard_slots_admin_delete on public.branch_guard_slots;
create policy branch_guard_slots_admin_delete on public.branch_guard_slots
  for delete to authenticated
  using (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

drop policy if exists branch_guard_slots_sa_insert on public.branch_guard_slots;
create policy branch_guard_slots_sa_insert on public.branch_guard_slots
  for insert to authenticated
  with check (
    (select is_active_user())
    and exists (
      select 1
      from public.detachment_supervisors ds
      join public.employees e on e.id = ds.employee_id
      join public.detachments asg_d on asg_d.id = ds.detachment_id
      join public.detachments tgt_d on tgt_d.id = branch_guard_slots.detachment_id
      where ds."position" = 'Security Assistant'
        and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
        and asg_d.client_id = tgt_d.client_id
    )
  );

drop policy if exists branch_guard_slots_sa_update on public.branch_guard_slots;
create policy branch_guard_slots_sa_update on public.branch_guard_slots
  for update to authenticated
  using (
    (select is_active_user())
    and exists (
      select 1
      from public.detachment_supervisors ds
      join public.employees e on e.id = ds.employee_id
      join public.detachments asg_d on asg_d.id = ds.detachment_id
      join public.detachments tgt_d on tgt_d.id = branch_guard_slots.detachment_id
      where ds."position" = 'Security Assistant'
        and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
        and asg_d.client_id = tgt_d.client_id
    )
  )
  with check (
    (select is_active_user())
    and exists (
      select 1
      from public.detachment_supervisors ds
      join public.employees e on e.id = ds.employee_id
      join public.detachments asg_d on asg_d.id = ds.detachment_id
      join public.detachments tgt_d on tgt_d.id = branch_guard_slots.detachment_id
      where ds."position" = 'Security Assistant'
        and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
        and asg_d.client_id = tgt_d.client_id
    )
  );

drop policy if exists branch_guard_slots_sa_delete on public.branch_guard_slots;
create policy branch_guard_slots_sa_delete on public.branch_guard_slots
  for delete to authenticated
  using (
    (select is_active_user())
    and exists (
      select 1
      from public.detachment_supervisors ds
      join public.employees e on e.id = ds.employee_id
      join public.detachments asg_d on asg_d.id = ds.detachment_id
      join public.detachments tgt_d on tgt_d.id = branch_guard_slots.detachment_id
      where ds."position" = 'Security Assistant'
        and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
        and asg_d.client_id = tgt_d.client_id
    )
  );

-- ---------------------------------------------------------------------------
-- guard_slot_history — append-only audit trail: read for any active user,
-- insert for admin OR the same-client Security Assistant.
-- 🚨 Production has NO update and NO delete policy here. That is reproduced
-- exactly: an authenticated UPDATE or DELETE affects zero rows and raises
-- nothing. Do not "fix" it in this migration.
-- ---------------------------------------------------------------------------
alter table public.guard_slot_history enable row level security;

drop policy if exists "Authenticated users can read guard slot history" on public.guard_slot_history;
create policy "Authenticated users can read guard slot history" on public.guard_slot_history
  for select to authenticated
  using ((select is_active_user()) and true);

drop policy if exists "Admins can insert guard slot history" on public.guard_slot_history;
create policy "Admins can insert guard slot history" on public.guard_slot_history
  for insert to authenticated
  with check (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

drop policy if exists guard_slot_history_sa_insert on public.guard_slot_history;
create policy guard_slot_history_sa_insert on public.guard_slot_history
  for insert to authenticated
  with check (
    (select is_active_user())
    and exists (
      select 1
      from public.detachment_supervisors ds
      join public.employees e on e.id = ds.employee_id
      join public.detachments asg_d on asg_d.id = ds.detachment_id
      join public.detachments tgt_d on tgt_d.id = guard_slot_history.detachment_id
      where ds."position" = 'Security Assistant'
        and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
        and asg_d.client_id = tgt_d.client_id
    )
  );

-- ---------------------------------------------------------------------------
-- notification_settings — the odd one out, reproduced as production has it:
-- ONE `for all` policy `to public` (not `to authenticated`), admin-only, and it
-- does NOT call is_active_user(). Because it is FOR ALL with a USING clause and
-- no WITH CHECK, Postgres reuses USING as the check for INSERT/UPDATE.
-- Admin-only for SELECT too, so a non-admin reads zero rows here.
-- ---------------------------------------------------------------------------
alter table public.notification_settings enable row level security;

drop policy if exists "Admins can manage notification settings" on public.notification_settings;
create policy "Admins can manage notification settings" on public.notification_settings
  for all
  using (
    exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

-- ---------------------------------------------------------------------------
-- POSTCONDITION — the catalog this migration just wrote must fingerprint
-- IDENTICALLY to production's, in both directions.
--
-- Accumulated into `problems` and raised ONCE, so a red replay is a complete
-- worklist rather than one defect per 2.5-minute CI round-trip. Every append is
-- `format(...)`, i.e. typed text — a bare literal would resolve `text[] || unknown`
-- to array-concat and die with `malformed array literal` instead of reporting.
-- ---------------------------------------------------------------------------
do $verify$
DECLARE
  tables text[] := ARRAY[
    'payroll_periods','idof_entries','temp_out_guards',
    'branch_guard_slots','guard_slot_history','notification_settings'];
  -- table|policy|cmd|roles|permissive|md5(using || E'\n##\n' || withcheck), with
  -- '~' standing in for a NULL clause. Read off production 2026-09-10.
  expected text[] := ARRAY[
    'branch_guard_slots|branch_guard_slots_admin_delete|d|authenticated|P|49e2e5ce2e49ca586bed547cf71d12d0',
    'branch_guard_slots|branch_guard_slots_admin_insert|a|authenticated|P|949ae188c2eb60a36fac261025d68d9d',
    'branch_guard_slots|branch_guard_slots_admin_update|w|authenticated|P|36641691a02ef5996c15d4fc11986d34',
    'branch_guard_slots|branch_guard_slots_read|r|authenticated|P|5e64fa476fdd697897fbd3f78ec6c121',
    'branch_guard_slots|branch_guard_slots_sa_delete|d|authenticated|P|183da882277d60b8f641638bd1ae332c',
    'branch_guard_slots|branch_guard_slots_sa_insert|a|authenticated|P|cadf194271223d39e5a8764c46ae6a2f',
    'branch_guard_slots|branch_guard_slots_sa_update|w|authenticated|P|06d90fa83610b451273687b364bb4351',
    'guard_slot_history|Admins can insert guard slot history|a|authenticated|P|949ae188c2eb60a36fac261025d68d9d',
    'guard_slot_history|Authenticated users can read guard slot history|r|authenticated|P|5e64fa476fdd697897fbd3f78ec6c121',
    'guard_slot_history|guard_slot_history_sa_insert|a|authenticated|P|b6f8252d276c98c5f1757a237495a1f1',
    'idof_entries|idof_admin_delete|d|authenticated|P|49e2e5ce2e49ca586bed547cf71d12d0',
    'idof_entries|idof_admin_insert|a|authenticated|P|949ae188c2eb60a36fac261025d68d9d',
    'idof_entries|idof_admin_update|w|authenticated|P|36641691a02ef5996c15d4fc11986d34',
    'idof_entries|idof_read_all|r|authenticated|P|5e64fa476fdd697897fbd3f78ec6c121',
    'notification_settings|Admins can manage notification settings|*|PUBLIC|P|ef4829753484d1107baee3b3e7d1fa66',
    'payroll_periods|payroll_periods_admin_delete|d|authenticated|P|49e2e5ce2e49ca586bed547cf71d12d0',
    'payroll_periods|payroll_periods_admin_insert|a|authenticated|P|949ae188c2eb60a36fac261025d68d9d',
    'payroll_periods|payroll_periods_admin_update|w|authenticated|P|36641691a02ef5996c15d4fc11986d34',
    'payroll_periods|payroll_periods_read|r|authenticated|P|5e64fa476fdd697897fbd3f78ec6c121',
    'temp_out_guards|temp_out_admin_delete|d|authenticated|P|49e2e5ce2e49ca586bed547cf71d12d0',
    'temp_out_guards|temp_out_admin_insert|a|authenticated|P|949ae188c2eb60a36fac261025d68d9d',
    'temp_out_guards|temp_out_admin_update|w|authenticated|P|36641691a02ef5996c15d4fc11986d34',
    'temp_out_guards|temp_out_read|r|authenticated|P|5e64fa476fdd697897fbd3f78ec6c121'
  ];
  actual   text[];
  t        text;
  no_rls   text := '';
  forced   text := '';
  lost_sel text := '';
  missing  text := '';
  extra    text := '';
  problems text[] := '{}';
BEGIN
  SELECT coalesce(array_agg(fp order by fp), '{}'::text[]) INTO actual
  FROM (
    SELECT c.relname || '|' || p.polname || '|' || p.polcmd::text || '|' ||
           (CASE WHEN cardinality(p.polroles) = 1 AND p.polroles[1] = 0 THEN 'PUBLIC'
                 ELSE (SELECT string_agg(r.rolname, ',' ORDER BY r.rolname)
                         FROM unnest(p.polroles) x(o) JOIN pg_roles r ON r.oid = x.o) END)
           || '|' || (CASE WHEN p.polpermissive THEN 'P' ELSE 'R' END)
           || '|' || md5(coalesce(pg_get_expr(p.polqual, p.polrelid), '~')
                         || E'\n##\n'
                         || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '~')) AS fp
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ANY (tables)
  ) s;

  FOREACH t IN ARRAY tables LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = t AND c.relkind = 'r' AND c.relrowsecurity
    ) THEN
      no_rls := no_rls || ' ' || t;
    END IF;

    -- Production has FORCE RLS off on all six. Forcing it would also subject the
    -- table OWNER to the policies, which no migration or repair here expects.
    IF EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = t AND c.relforcerowsecurity
    ) THEN
      forced := forced || ' ' || t;
    END IF;

    -- POSITIVE CONTROL. Turning RLS on is only half the posture: the read
    -- policies above are meaningless if the session role has lost the underlying
    -- SELECT grant, and the app reads all six through the caller's own session.
    -- Asserted in the positive direction so a future over-broad revoke sweep is
    -- red here rather than a 42501 in production.
    IF NOT has_table_privilege('authenticated', 'public.' || t, 'select') THEN
      lost_sel := lost_sel || ' ' || t;
    END IF;
  END LOOP;

  SELECT coalesce(string_agg(' ' || e, ''), '') INTO missing
  FROM unnest(expected) e WHERE NOT (e = ANY (actual));

  SELECT coalesce(string_agg(' ' || a, ''), '') INTO extra
  FROM unnest(actual) a WHERE NOT (a = ANY (expected));

  IF no_rls <> '' THEN
    problems := problems || format('RLS is NOT enabled on:%s — the ALTER TABLE above did not take', no_rls);
  END IF;
  IF forced <> '' THEN
    problems := problems || format('FORCE row level security is ON for:%s — production has it OFF on all six', forced);
  END IF;
  IF lost_sel <> '' THEN
    problems := problems || format('authenticated LOST SELECT on:%s — the read policies here are load-bearing for the session-role reads in app/ and lib/; restore the grant', lost_sel);
  END IF;
  IF missing <> '' THEN
    problems := problems || format('policy fingerprint(s) production has and this database does not:%s — a policy was dropped, renamed, re-roled, or its expression is not verbatim', missing);
  END IF;
  IF extra <> '' THEN
    problems := problems || format('policy fingerprint(s) this database has and production does not:%s — an extra or drifted policy on one of the six', extra);
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'% postcondition(s) failed:\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;

  RAISE NOTICE 'RLS enabled on % tables; % policies fingerprint-identical to production 2026-09-10; authenticated SELECT intact throughout',
    array_length(tables, 1), array_length(expected, 1);
END
$verify$;
