-- Tier 3 items 15b/c: covering indexes for all 16 unindexed FKs on the three
-- hot tables the audit called out (guard_movement_reports, awol_notices,
-- dar_relief_coverage) -- mostly nullable audit columns, so the indexes are
-- tiny -- plus drop the never-used 2.8MB idx_audit_log_metadata_gin.

CREATE INDEX IF NOT EXISTS idx_awol_notices_approved_by          ON public.awol_notices (approved_by);
CREATE INDEX IF NOT EXISTS idx_awol_notices_proof_uploaded_by    ON public.awol_notices (proof_uploaded_by);
CREATE INDEX IF NOT EXISTS idx_awol_notices_registry_edited_by   ON public.awol_notices (registry_edited_by);
CREATE INDEX IF NOT EXISTS idx_awol_notices_registry_entered_by  ON public.awol_notices (registry_entered_by);
CREATE INDEX IF NOT EXISTS idx_awol_notices_resolved_by          ON public.awol_notices (resolved_by);

CREATE INDEX IF NOT EXISTS idx_dar_relief_coverage_created_by            ON public.dar_relief_coverage (created_by);
CREATE INDEX IF NOT EXISTS idx_dar_relief_coverage_relief_guard_id       ON public.dar_relief_coverage (relief_guard_id);
CREATE INDEX IF NOT EXISTS idx_dar_relief_coverage_relief_movement_id    ON public.dar_relief_coverage (relief_movement_id);
CREATE INDEX IF NOT EXISTS idx_dar_relief_coverage_source_detachment_id  ON public.dar_relief_coverage (source_detachment_id);
CREATE INDEX IF NOT EXISTS idx_dar_relief_coverage_source_post_id        ON public.dar_relief_coverage (source_post_id);

CREATE INDEX IF NOT EXISTS idx_gmr_cancelled_by          ON public.guard_movement_reports (cancelled_by);
CREATE INDEX IF NOT EXISTS idx_gmr_prior_detachment_id   ON public.guard_movement_reports (prior_detachment_id);
CREATE INDEX IF NOT EXISTS idx_gmr_rbtd_called_person_id ON public.guard_movement_reports (rbtd_called_person_id);
CREATE INDEX IF NOT EXISTS idx_gmr_rbtd_ias_record_id    ON public.guard_movement_reports (rbtd_ias_record_id);
CREATE INDEX IF NOT EXISTS idx_gmr_rbtd_texted_person_id ON public.guard_movement_reports (rbtd_texted_person_id);
CREATE INDEX IF NOT EXISTS idx_gmr_withdrawn_by          ON public.guard_movement_reports (withdrawn_by);

DROP INDEX IF EXISTS public.idx_audit_log_metadata_gin;
