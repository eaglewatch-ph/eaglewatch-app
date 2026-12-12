-- Curate the assignable "departments" and merge "Manages" into one list.
--
-- Context (2026-06-22):
--  * `sa`, `supervisor`, `website-leads` stay valid CLASSIFICATIONS in code
--    (they tag dashboard cards/anomalies — see lib/dashboard) but are no longer
--    ASSIGNABLE departments in the RBAC pickers (ASSIGNABLE_DEPARTMENTS). SA &
--    Supervisor are roles; website-leads is a section. `hr` is the new
--    department. So the permissions matrix now only shows the 7 assignable
--    departments — drop any restriction rows for the non-assignable ones so the
--    matrix has no hidden/unmanageable state. (Currently only sa & supervisor
--    have such rows; none affect any profile.)
--  * `manager_classifications` (the old "Manages" field, used only by the
--    notification registry's class_manager targets) was empty on every profile.
--    We drop its separate UI and keep it in sync with `admin_classifications`,
--    so one "Departments" list drives both access and notification routing.

-- 1. Drop restriction rows for non-assignable classifications.
DELETE FROM admin_section_restrictions
WHERE classification IN ('sa', 'supervisor', 'website-leads');

-- 2. Merge "Manages" into "Departments": keep manager_classifications in sync
--    with admin_classifications. Net-zero on who gets notified (the paired
--    class_admin target already covers the same admins) but makes the single
--    Departments list authoritative for class_manager routing too.
UPDATE profiles
SET manager_classifications = COALESCE(admin_classifications, '{}')
WHERE COALESCE(admin_classifications, '{}') <> COALESCE(manager_classifications, '{}');
