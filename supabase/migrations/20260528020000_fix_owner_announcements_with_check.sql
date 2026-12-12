-- Fix RLS hole on owner_announcements flagged by Supabase Security Advisor
-- (lint: rls_policy_always_true).
--
-- The original policy in 20260526100200_owner_announcements.sql declared
-- WITH CHECK (true) on a FOR ALL policy. That makes USING gate
-- SELECT/UPDATE/DELETE to super_admin, but INSERT (which is governed by
-- WITH CHECK only) was open to any authenticated user. Effect: any signed-in
-- user could bypass the post_owner_announcement RPC and INSERT directly,
-- pushing an arbitrary banner into the admin dashboard.
--
-- This migration drops + recreates the policy so WITH CHECK mirrors USING.
-- The intended write path remains post_owner_announcement (security invoker
-- + pg_advisory_xact_lock), which continues to work because super_admin
-- callers still satisfy WITH CHECK.

drop policy if exists owner_announcements_write_super_admin on public.owner_announcements;

create policy owner_announcements_write_super_admin
  on public.owner_announcements
  for all
  to authenticated
  using (
    (select roles from public.profiles where id = (select auth.uid()))
      @> array['super_admin']::text[]
  )
  with check (
    (select roles from public.profiles where id = (select auth.uid()))
      @> array['super_admin']::text[]
  );
