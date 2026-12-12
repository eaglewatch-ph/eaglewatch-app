-- supabase/migrations/20261223100100_guard_soundoffs_session_write_policies.sql
-- EW #2355 round 1 (R1-B1), closes issue #2442. Session clients can no longer UPDATE or DELETE guard_soundoffs.
--
-- WHY. 20261223100000_guard_soundoff_locked_writes.sql moved every guard sound-off writer (Trash single / silent / bulk, edit and type change, super-admin Restore, the duplicates
-- tools) behind service-role RPCs that commit under the per-guard advisory lock after re-reading the judged snapshot. The two session policies below were the only way left to
-- write the table WITHOUT that lock (and without the own-report payroll-period check): an active submitter, or any admin-tier session, could still UPDATE / DELETE a row through
-- PostgREST. With no UPDATE / DELETE policy RLS hides every row from a session write (0 rows, no error), so the locked RPCs are the only writers. The service role bypasses RLS
-- and is unaffected; INSERT and SELECT policies are untouched.
--
-- APPLY ORDER: AFTER the app that calls the RPCs is deployed (this PR's app code). The app BEFORE this PR still updated / deleted through these policies (updateGuardSoundoff,
-- deleteGuardSoundoff*): applying this first would silently turn those writes into "0 rows". The app code of this PR has no session-client guard_soundoffs UPDATE / DELETE left
-- (grep of .from('guard_soundoffs') with .update / .delete: none outside the service-role / admin clients).
--
-- ROLLBACK (the policies exactly as 20261207100001_own_site_write_scope.sql section 4 created them):
--   create policy "guard_soundoffs: submitter or admin update" on public.guard_soundoffs
--     as permissive for update to authenticated
--     using ((select public.is_active_user()) and ((select public.is_admin_tier()) or (submitted_by = (select auth.uid()) and not filed_on_behalf)))
--     with check ((select public.is_active_user()) and ((select public.is_admin_tier()) or (submitted_by = (select auth.uid()) and not filed_on_behalf)));
--   create policy "guard_soundoffs: submitter or admin delete" on public.guard_soundoffs
--     as permissive for delete to authenticated
--     using ((select public.is_active_user()) and ((select public.is_admin_tier()) or (submitted_by = (select auth.uid()) and not filed_on_behalf)));
--
-- Neither dropped policy used the legacy literal admin role (both gate on is_admin_tier()), so docs/rls/admin-tier-baseline.json lists neither; the policy snapshot loses both entries.

drop policy if exists "guard_soundoffs: submitter or admin update" on public.guard_soundoffs;
drop policy if exists "guard_soundoffs: submitter or admin delete" on public.guard_soundoffs;

do $post$
declare
  v_left text;
begin
  select string_agg(p.policyname || ' (' || p.cmd || ')', ', ') into v_left
    from pg_policies p
   where p.schemaname = 'public' and p.tablename = 'guard_soundoffs' and p.cmd in ('UPDATE', 'DELETE', 'ALL');
  if v_left is not null then
    raise exception 'guard_soundoffs session write policies postcondition failed: still present: %', v_left;
  end if;
  if not exists (select 1 from pg_class c where c.oid = 'public.guard_soundoffs'::regclass and c.relrowsecurity) then
    raise exception 'guard_soundoffs session write policies postcondition failed: row level security is off';
  end if;
  -- R2-S1: each command on its own, so losing either policy fails (one surviving policy must not hide the other's loss)
  if not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = 'guard_soundoffs' and p.cmd = 'SELECT') then
    raise exception 'guard_soundoffs session write policies postcondition failed: the SELECT policy is gone';
  end if;
  if not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = 'guard_soundoffs' and p.cmd = 'INSERT') then
    raise exception 'guard_soundoffs session write policies postcondition failed: the INSERT policy is gone';
  end if;
end
$post$;
