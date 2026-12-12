-- Backfill 'admin' for any profile that has super_admin or department_manager
-- but not the legacy 'admin' bit. These users are currently blocked at the
-- Postgres RLS layer (@> ARRAY['admin'] policies) even though the app-layer
-- isAdminRole() check now passes for them.
--
-- Idempotent: no-op if no such profiles exist.
-- Does NOT touch admin-only profiles (['admin'] with no RBAC roles) — they
-- already pass all checks and will naturally gain RBAC roles when the admin
-- assigns them via the UserEditSheet.
UPDATE profiles
SET roles = array_append(roles, 'admin')
WHERE (roles @> ARRAY['super_admin']::text[] OR roles @> ARRAY['department_manager']::text[])
  AND NOT roles @> ARRAY['admin']::text[];
