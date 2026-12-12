-- Spec A (A2) — GATED BACKFILL. Apply ONLY when the A2 UI merges (the deployed
-- section must render before historical applied AOs are moved here, or they
-- vanish from the live Acknowledged section). Every applied Assignment Order
-- sitting in 'acknowledged' becomes 'deployed' so the DEPLOYED table is
-- populated from history. Scoped to assignment_order only — for_interview /
-- for_ojt are AO-like but NOT deployments and stay 'acknowledged'. Category is
-- derived at read time from the already-captured prior_status; rows with a null
-- prior_status still appear in DEPLOYED (category "Other").
update public.guard_movement_reports
set review_status = 'deployed'
where movement_type = 'assignment_order'
  and review_status = 'acknowledged'
  and applied_to_status = true;
