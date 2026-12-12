-- Registry flip: personal:request_cancelled — the last owner-decision holdout
-- from Notification Settings PR2 (20260721210000).
--
-- PR2 deferred this kind because its LEGACY audience is conditional on WHO
-- cancelled (lib/guard-requests/notifications.ts recipientsForEvent):
--     subject_guard                                (always)
--   + admin_pool     when the filing supervisor cancelled their own request
--   + filing supervisor  when an admin cancelled
-- — inexpressible as a static AudienceTarget[].
--
-- The flip now follows the PR2 playbook (audience rewritten to legacy parity,
-- THEN route_via_registry=true, same migration) via the same mechanism the
-- movements dispatcher used for its filer kinds: the registry row carries the
-- UNION of every leg legacy could send — so each leg is visible + editable in
-- Notification Settings — and the dispatcher re-applies the actor-conditional
-- guard per recipient (filterCancelledRegistryRecipients in
-- lib/guard-requests/notifications.ts), keeping day-1 recipients exactly the
-- legacy set. Documented deltas, mirroring PR2's accepted ones:
--   * inactive-admin drop — the registry resolves all_admins against ACTIVE
--     profiles; legacy admin_pool had no status filter.
--   * no self-notify — a filing supervisor who ALSO holds the admin role no
--     longer receives the admin-pool copy of their OWN cancellation (matches
--     the movements filer-kind semantic).
--
-- The old seeded audience (class_admin/class_manager deployment +
-- filing_supervisor + subject_guard) was aspirational, never live (the kind
-- routed legacy) — it is replaced wholesale, and the owner can re-narrow
-- all_admins to the deployment classification in Settings afterwards.
--
-- Replay-safe: plain UPDATE keyed on the row seeded by
-- 20260604182000_notification_registry_seed.sql; 0 rows matched is a no-op.

UPDATE notification_registry
SET audience = '[{"t":"subject_guard"},{"t":"filing_supervisor"},{"t":"all_admins"}]'::jsonb,
    route_via_registry = true,
    description = 'Fires when a guard request is cancelled. The cancelling side is not re-notified: a supervisor cancelling their own request notifies the admin audience + subject guard; an admin cancellation notifies the filing supervisor + subject guard.'
WHERE source = 'personal' AND key = 'request_cancelled';
