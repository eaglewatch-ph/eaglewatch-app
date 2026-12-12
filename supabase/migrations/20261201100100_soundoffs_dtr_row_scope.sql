-- supabase/migrations/20261201100100_soundoffs_dtr_row_scope.sql
-- SA + supervisor ROW scope for sound-offs and DTR (docs/plans/2026-11-14-sa-supervisor-rls-scope.md, Task 2). Below the admin tier a reader
-- sees the rows filed at their own detachments, whoever the guard is: the role-wide `sa` / `supervisor` arms go; the own arms stay.
--
-- Predicate P(row, row_date), admin arm first (every helper call an InitPlan; `::uuid[]` cast required, see 20260905140000):
--   (select is_admin_tier())
--   or detachment_id = any ((select viewer_scope_detachment_ids())::uuid[])
--   or (detachment_id is null and store_id = any ((select viewer_scope_store_ids())::uuid[]))      -- store arm ONLY when no detachment
--   or (detachment_id = any ((select viewer_coverage_detachment_ids())::uuid[]) and <row_date inside one of the caller's windows>)
--   the window test is `exists (select 1 from unnest((select viewer_coverage_window_detachments())::uuid[], (select ..._froms())::date[], (select ..._untils())::date[]) w(d, f, u) where w.d = detachment_id and row_date between w.f and w.u)`:
--   plain SQL over three statement-level InitPlans, NOT viewer_covers() per row (a non-inlined DEFINER call per candidate row, 62 ms vs 0.7 ms)
-- The store arm is gated on detachment_id IS NULL because sound-off store_id is the guard's HOME store while detachment_id is the HOST
-- picked on the form: matching the store alone would let a home-store SA read host-site rows.
-- row_date: DTR = work_date; sound-offs = the Asia/Manila date of submitted_at, and the coverage arm ALSO accepts the date 12 h earlier so a
-- night-shift End the morning after the window's last day stays visible (the same tail as is_inspection_supervisor, 20260707120001).
-- The array gate runs first, so the non-leakproof timezone() costs nothing for rows of detachments the caller never covered.
--
-- Own arms: sound-off `submitted_by = auth.uid()` (a guard keeps their own rows anywhere); DTR `guard_id = any (viewer_employee_ids())`
-- (an SA's own cover-up rows; sa / supervisor accounts only, plain guards still have NO DTR read).
-- DTR insert / confirm update (USING + WITH CHECK) / delete take P (without the own arm). guard_soundoffs UPDATE / DELETE are untouched
-- (submitter-or-admin literals, baselined; admin-tier batches B3-B5).
--
-- Audit side tables (readable by EVERY active user until now: `USING (true)` behind is_active_user) now follow their parent row's RLS:
--   guard_soundoff_audit.soundoff_id -> guard_soundoffs, dtr_confirmation_audit.dtr_entry_id -> dtr_entries,
--   sa_coverup_reviews.dtr_entry_id -> dtr_entries. All three FKs are ON DELETE CASCADE, so no audit row outlives its parent; the admin tier
--   is named explicitly. sa_coverup_reviews_admin_write (FOR ALL, literal admin) is untouched.
--
-- ROLLBACK (the previous policies, deparsed from the live catalog 2026-11-14; run in reverse migration order, after migrations 3-5):
--   drop policy if exists "guard_soundoffs: read own or higher" on public.guard_soundoffs;
--   create policy "guard_soundoffs: read own or higher" on public.guard_soundoffs
--     as permissive for select to authenticated
--     using ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles
--      FROM profiles
--     WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text, 'supervisor'::text, 'sa'::text]))));
--   drop policy if exists "dtr: sa admin delete" on public.dtr_entries;
--   create policy "dtr: sa admin delete" on public.dtr_entries
--     as permissive for delete to authenticated
--     using ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
--      FROM profiles
--     WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])));
--   drop policy if exists "dtr: sa admin insert" on public.dtr_entries;
--   create policy "dtr: sa admin insert" on public.dtr_entries
--     as permissive for insert to authenticated
--     with check ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
--      FROM profiles
--     WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])));
--   drop policy if exists "dtr: sa and above can read" on public.dtr_entries;
--   create policy "dtr: sa and above can read" on public.dtr_entries
--     as permissive for select to authenticated
--     using ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
--      FROM profiles
--     WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])));
--   drop policy if exists "dtr: sa confirm update" on public.dtr_entries;
--   create policy "dtr: sa confirm update" on public.dtr_entries
--     as permissive for update to authenticated
--     using ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
--      FROM profiles
--     WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])))
--     with check ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
--      FROM profiles
--     WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])));
--   drop policy if exists "guard_soundoff_audit: authenticated read" on public.guard_soundoff_audit;
--   create policy "guard_soundoff_audit: authenticated read" on public.guard_soundoff_audit
--     as permissive for select to authenticated
--     using ((( SELECT is_active_user() AS is_active_user) AND true));
--   drop policy if exists "dtr_confirmation_audit: authenticated read" on public.dtr_confirmation_audit;
--   create policy "dtr_confirmation_audit: authenticated read" on public.dtr_confirmation_audit
--     as permissive for select to authenticated
--     using ((( SELECT is_active_user() AS is_active_user) AND true));
--   drop policy if exists "sa_coverup_reviews_read" on public.sa_coverup_reviews;
--   create policy "sa_coverup_reviews_read" on public.sa_coverup_reviews
--     as permissive for select to authenticated
--     using (is_active_user());

-- 1. guard_soundoffs: read own or higher
drop policy if exists "guard_soundoffs: read own or higher" on public.guard_soundoffs;
create policy "guard_soundoffs: read own or higher" on public.guard_soundoffs
  as permissive for select to authenticated
  using (
    (select public.is_active_user()) and (
      submitted_by = (select auth.uid())
      or (select public.is_admin_tier())
      or detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
      or (detachment_id is null and store_id = any ((select public.viewer_scope_store_ids())::uuid[]))
      or (
        detachment_id = any ((select public.viewer_coverage_detachment_ids())::uuid[])
        and exists (
          select 1
            from unnest(
              (select public.viewer_coverage_window_detachments())::uuid[],
              (select public.viewer_coverage_window_froms())::date[],
              (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
           where w.d = detachment_id and (
                   (submitted_at at time zone 'Asia/Manila')::date between w.f and w.u
                   or ((submitted_at - interval '12 hours') at time zone 'Asia/Manila')::date between w.f and w.u
                 )
        )
      )
    )
  );

-- 2. dtr_entries: read / insert / confirm update / delete
drop policy if exists "dtr: sa and above can read" on public.dtr_entries;
create policy "dtr: sa and above can read" on public.dtr_entries
  as permissive for select to authenticated
  using (
    (select public.is_active_user()) and (
      guard_id = any ((select public.viewer_employee_ids())::uuid[])
      or (select public.is_admin_tier())
      or detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
      or (detachment_id is null and store_id = any ((select public.viewer_scope_store_ids())::uuid[]))
      or (
        detachment_id = any ((select public.viewer_coverage_detachment_ids())::uuid[])
        and exists (
          select 1
            from unnest(
              (select public.viewer_coverage_window_detachments())::uuid[],
              (select public.viewer_coverage_window_froms())::date[],
              (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
           where w.d = detachment_id and work_date between w.f and w.u
        )
      )
    )
  );

drop policy if exists "dtr: sa admin insert" on public.dtr_entries;
create policy "dtr: sa admin insert" on public.dtr_entries
  as permissive for insert to authenticated
  with check (
    (select public.is_active_user()) and (
      (select public.is_admin_tier())
      or detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
      or (detachment_id is null and store_id = any ((select public.viewer_scope_store_ids())::uuid[]))
      or (
        detachment_id = any ((select public.viewer_coverage_detachment_ids())::uuid[])
        and exists (
          select 1
            from unnest(
              (select public.viewer_coverage_window_detachments())::uuid[],
              (select public.viewer_coverage_window_froms())::date[],
              (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
           where w.d = detachment_id and work_date between w.f and w.u
        )
      )
    )
  );

drop policy if exists "dtr: sa confirm update" on public.dtr_entries;
create policy "dtr: sa confirm update" on public.dtr_entries
  as permissive for update to authenticated
  using (
    (select public.is_active_user()) and (
      (select public.is_admin_tier())
      or detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
      or (detachment_id is null and store_id = any ((select public.viewer_scope_store_ids())::uuid[]))
      or (
        detachment_id = any ((select public.viewer_coverage_detachment_ids())::uuid[])
        and exists (
          select 1
            from unnest(
              (select public.viewer_coverage_window_detachments())::uuid[],
              (select public.viewer_coverage_window_froms())::date[],
              (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
           where w.d = detachment_id and work_date between w.f and w.u
        )
      )
    )
  )
  with check (
    (select public.is_active_user()) and (
      (select public.is_admin_tier())
      or detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
      or (detachment_id is null and store_id = any ((select public.viewer_scope_store_ids())::uuid[]))
      or (
        detachment_id = any ((select public.viewer_coverage_detachment_ids())::uuid[])
        and exists (
          select 1
            from unnest(
              (select public.viewer_coverage_window_detachments())::uuid[],
              (select public.viewer_coverage_window_froms())::date[],
              (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
           where w.d = detachment_id and work_date between w.f and w.u
        )
      )
    )
  );

drop policy if exists "dtr: sa admin delete" on public.dtr_entries;
create policy "dtr: sa admin delete" on public.dtr_entries
  as permissive for delete to authenticated
  using (
    (select public.is_active_user()) and (
      (select public.is_admin_tier())
      or detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
      or (detachment_id is null and store_id = any ((select public.viewer_scope_store_ids())::uuid[]))
      or (
        detachment_id = any ((select public.viewer_coverage_detachment_ids())::uuid[])
        and exists (
          select 1
            from unnest(
              (select public.viewer_coverage_window_detachments())::uuid[],
              (select public.viewer_coverage_window_froms())::date[],
              (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
           where w.d = detachment_id and work_date between w.f and w.u
        )
      )
    )
  );

-- 3. audit side tables follow the parent's row scope (the parent's own RLS decides inside the EXISTS, as the caller)
drop policy if exists "guard_soundoff_audit: authenticated read" on public.guard_soundoff_audit;
create policy "guard_soundoff_audit: authenticated read" on public.guard_soundoff_audit
  as permissive for select to authenticated
  using (
    (select public.is_active_user()) and (
      (select public.is_admin_tier())
      or exists (select 1 from public.guard_soundoffs p where p.id = guard_soundoff_audit.soundoff_id)
    )
  );

drop policy if exists "dtr_confirmation_audit: authenticated read" on public.dtr_confirmation_audit;
create policy "dtr_confirmation_audit: authenticated read" on public.dtr_confirmation_audit
  as permissive for select to authenticated
  using (
    (select public.is_active_user()) and (
      (select public.is_admin_tier())
      or exists (select 1 from public.dtr_entries p where p.id = dtr_confirmation_audit.dtr_entry_id)
    )
  );

drop policy if exists "sa_coverup_reviews_read" on public.sa_coverup_reviews;
create policy "sa_coverup_reviews_read" on public.sa_coverup_reviews
  as permissive for select to authenticated
  using (
    (select public.is_active_user()) and (
      (select public.is_admin_tier())
      or exists (select 1 from public.dtr_entries p where p.id = sa_coverup_reviews.dtr_entry_id)
    )
  );
