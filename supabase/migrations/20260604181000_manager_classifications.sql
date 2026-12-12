-- 20260604_181000_manager_classifications.sql
-- Per-department managers (notification routing + identity). A user may
-- manage one or more departments; resolved as the "X Manager" audience
-- target. This does NOT alter the access matrix — super_admin /
-- department_manager still bypass; classification restrictions unchanged.
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS manager_classifications text[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN public.profiles.manager_classifications IS
  'Departments this user manages (subset of ADMIN_CLASSIFICATIONS). Routing + identity only; not an access tier in Phase 1.';
