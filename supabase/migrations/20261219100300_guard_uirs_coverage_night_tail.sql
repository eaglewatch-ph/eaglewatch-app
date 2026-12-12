-- supabase/migrations/20261219100300_guard_uirs_coverage_night_tail.sql
-- PR B, migration E (plan: ~/claude-notes/plans/2026-11-17-ew-pr-b-plan.md, Task 12; owner item 3a). Idempotent: drop-if-exists + create.
--
-- The coverage arm of "guard_uirs: read scoped" tested only the Manila DATE of incident_date against the covering window. The sound-off coverage arm
-- (20261201100100) also accepts a row whose date 12 h EARLIER is inside the window (a post-midnight night-shift report belongs to the previous duty
-- day). So a post-midnight UIR (< 08:00) filed the day after the window was hidden from the covering SA although its night-shift start was visible
-- (g9 in supabase/tests/rls_uir_shortfall_coverage_read.test.sql). This adds the same 12 h tail, and ONLY the tail: every other arm is verbatim from
-- 20261201100200. "guard_uirs: update" is untouched (coverers still read, they do not edit); the ai_grammar_* helpers are untouched.
--
-- ROLLBACK: re-create the policy with the coverage window test `(incident_date at time zone 'Asia/Manila')::date between w.f and w.u` only
-- (section 1 of 20261201100200_guard_uirs_row_scope.sql, verbatim).

set local lock_timeout = '5s';

drop policy if exists "guard_uirs: read scoped" on public.guard_uirs;
create policy "guard_uirs: read scoped" on public.guard_uirs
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
           where w.d = detachment_id
             and (
               (incident_date at time zone 'Asia/Manila')::date between w.f and w.u
               or ((incident_date - interval '12 hours') at time zone 'Asia/Manila')::date between w.f and w.u
             )
        )
      )
    )
  );
