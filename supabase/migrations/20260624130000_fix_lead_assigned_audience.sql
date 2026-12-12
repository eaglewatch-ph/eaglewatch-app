-- Fix a malformed audience target that crashed the Notification Settings page.
--
-- The seed in 20260616120000_website_leads_inbox.sql inserted the registry row
-- (personal, website.lead_assigned) with audience '[{"t":"specific_users"}]' —
-- a `specific_users` target WITHOUT the required `ids` array. That bypassed
-- validateRegistryPatch (which rejects specific_users without ids[]) because it
-- was a direct INSERT. When the settings page renders that row's audience chip,
-- audienceLabel() reads `t.ids.length` → "Cannot read properties of undefined
-- (reading 'length')" → the whole admin Notification Settings page error-boundaries.
--
-- This notification routes via code (route_via_registry = false): the recipient
-- is the lead's assignee, resolved in the website-leads assignment action — NOT
-- via the registry audience. The correct sentinel for "keep the code's existing
-- recipient logic, don't override" is `retain`, which every other dynamically
-- routed personal notification uses. Switch the placeholder to `retain`.
--
-- Idempotent: guarded on the exact bad value, so re-runs and already-correct
-- rows are no-ops.

UPDATE public.notification_registry
   SET audience = '[{"t":"retain"}]'::jsonb
 WHERE source = 'personal'
   AND key = 'website.lead_assigned'
   AND audience = '[{"t":"specific_users"}]'::jsonb;
