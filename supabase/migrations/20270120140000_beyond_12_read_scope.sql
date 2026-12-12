-- Beyond-12 reports: scope the SELECT policy to the caller's own detachments / stores (#2300).
-- WHY   "beyond_12: read own or higher" (last rewritten in 20261216090200_rls_b3a_u3_time_reports) let EVERY active sa / supervisor read every
--       Beyond-12 report org-wide (guard names, incident details), not just the detachments they handle.
-- WHAT  The policy is rewritten in place with ALTER POLICY (never absent), same row scope as guard_soundoffs (20261201100100_soundoffs_dtr_row_scope):
--         the filer's own rows; the admin tier (Post Deployment / Manhour acknowledgers are admin-tier classifications, so they keep org-wide read);
--         rows of the caller's linked detachments (viewer_scope_detachment_ids, head-SA clients included); a legacy guard-filed row (filed_via = 'guard' AND
--         no detachment_id) matched on store_id (viewer_scope_store_ids); a supervisor-filed row never matches on store, since beyond12_file stores the
--         guard's HOME store whatever detachment the incident was at; and a live supervisor coverage window on that detachment, keyed on incident_date.
--       No merge_detachment restatement: since 20270119100100_merge_detachment_keeps_history (#3035) a merge already re-points beyond_12_hours
--       rows to dst, so a merged detachment's reports never fall back to the store arm through the FK's ON DELETE SET NULL (R1-B1).
--       Writes are untouched (already closed; only the beyond12_* SECURITY DEFINER RPCs write). No readers outside the policy change.
-- ROLLBACK  only the policy changes here (merge_detachment's beyond_12_hours re-point lives in 20270119100100 and stays); restore the policy with
--           ALTER POLICY "beyond_12: read own or higher" ON public.beyond_12_hours TO authenticated
--             USING ((SELECT is_active_user()) AND ((submitted_by = (SELECT auth.uid())) OR (SELECT is_admin_tier())
--               OR ((SELECT profiles.roles FROM profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['sa'::text, 'supervisor'::text])));
-- Proof: supabase/tests/beyond_12_supervisor_schema.test.sql.
set local lock_timeout = '5s';

ALTER POLICY "beyond_12: read own or higher" ON public.beyond_12_hours TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      submitted_by = (SELECT auth.uid())
      OR (SELECT public.is_admin_tier())
      OR detachment_id = ANY ((SELECT public.viewer_scope_detachment_ids())::uuid[])
      OR (detachment_id IS NULL AND filed_via = 'guard' AND store_id = ANY ((SELECT public.viewer_scope_store_ids())::uuid[]))
      OR (
        detachment_id = ANY ((SELECT public.viewer_coverage_detachment_ids())::uuid[])
        AND EXISTS (
          SELECT 1
            FROM unnest(
              (SELECT public.viewer_coverage_window_detachments())::uuid[],
              (SELECT public.viewer_coverage_window_froms())::date[],
              (SELECT public.viewer_coverage_window_untils())::date[]) AS w(d, f, u)
           WHERE w.d = detachment_id AND incident_date BETWEEN w.f AND w.u
        )
      )
    )
  );
