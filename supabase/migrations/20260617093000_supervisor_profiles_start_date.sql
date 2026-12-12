-- Add per-supervisor Start Date (the date the supervisor started in their
-- supervisory role / promotion date). Distinct from:
--   • employees hire date
--   • assignment-order date
--   • supervisor_profiles.promotion_order_date (the PO *document* creation date)
-- One value per employee. Edited on the Supervisor Profile tab and the
-- detachment Supervisors tab; surfaced on the HR Supervisors roster, the
-- Promotion Order document, the Allowance Review export, the DAR-coverage
-- primary-supervisor list, and the detachment command drawer.
ALTER TABLE public.supervisor_profiles
  ADD COLUMN IF NOT EXISTS start_date date;

COMMENT ON COLUMN public.supervisor_profiles.start_date IS
  'Date the supervisor started in their supervisory role (promotion/start date). Distinct from promotion_order_date (the PO document creation date). One value per employee.';
