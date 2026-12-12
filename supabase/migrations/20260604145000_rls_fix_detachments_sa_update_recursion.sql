-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- RLS hotfix: detachments UPDATE → 42P17 "infinite recursion detected in
-- policy for relation detachments".
--
-- Cause: `detachments: sa_update` USING/WITH CHECK contains
--   EXISTS(SELECT 1 ... JOIN detachments asg_d ... WHERE asg_d.client_id = detachments.client_id)
-- i.e. the policy reads `detachments` inside its own expansion (a
-- self-reference). This was latent until PR #160 (RLS status-gating) wrapped
-- the detachments SELECT policy from a trivial `true` to
-- `is_active_user() AND true`; the non-trivial SELECT policy forces the
-- planner to expand RLS on the `asg_d` self-reference, tipping it into
-- recursion. Result: EVERY authenticated UPDATE on detachments fails
-- (status toggle, edit form, bulk-status); SELECT is unaffected.
--
-- Fix (same pattern as the profiles `is_admin()` hotfix): move the
-- self-read into a SECURITY DEFINER helper that bypasses RLS, so the policy
-- no longer reads `detachments` inside its own expansion. Semantics are
-- preserved exactly: an SA may write any detachment belonging to a client
-- they supervise (client-wide), gated by is_active_user().

create or replace function public.sa_supervised_client_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select distinct asg_d.client_id
  from detachment_supervisors ds
  join employees e      on e.id = ds.employee_id
  join detachments asg_d on asg_d.id = ds.detachment_id
  where ds.position = 'Security Assistant'
    and ((select auth.uid()) = e.user_id or (select auth.uid()) = any(e.linked_user_ids))
    and asg_d.client_id is not null;
$$;

revoke execute on function public.sa_supervised_client_ids() from public, anon;
grant  execute on function public.sa_supervised_client_ids() to authenticated;

alter policy "detachments: sa_update" on public.detachments
  using      ( (select public.is_active_user())
               and detachments.client_id in (select public.sa_supervised_client_ids()) )
  with check ( (select public.is_active_user())
               and detachments.client_id in (select public.sa_supervised_client_ids()) );
