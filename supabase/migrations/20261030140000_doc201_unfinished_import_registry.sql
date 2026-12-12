-- 201-list "import left unfinished" heads-up.
--
-- A 201 import that stops halfway (or is overtaken by a newer import) sits in the
-- Import page's Finish / Discard list until someone opens it; nothing tells
-- anyone. The hourly cron /api/cron/doc201-unfinished-import sends ONE
-- aggregated admin notification (kind doc201_import.unfinished) when a batch has
-- been unfinished for more than an hour, at most once per batch per PHT day. The
-- text carries counts, the oldest age and where to go - never a filename.
--
-- Audience = doc201_import.columns_dropped (owner + global department managers +
-- deployment classification + medical): the people who run or depend on the import.
--
-- RELEASE: owner's explicit go needed before this reaches prod (apply via
-- apply_migration, never db push; dry run in begin/rollback first), BEFORE the
-- code merges. The cron fails CLOSED if the registry row is missing (no
-- notification, no cursor write), which is defensive only - not an alternative order.
-- BACKOUT: set the registry row enabled = false (the cron then still reports its
-- degraded verdict but sends nothing). Do not delete the row.
--
-- Seed rows only, in existing tables: no new table, policy, function or grant.

insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','doc201_import.unfinished','201 import left unfinished',
   'Hourly check: a 201-list import that stopped halfway, or was overtaken by a newer import, and has been unfinished for more than an hour. One notification per run, at most once per batch per day. Open Expiring Files > Import and press Finish import (or Discard if a newer import has since been saved).',
   'Deployment','medium',true,true,array['in_app','email'],false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"},{"t":"class_admin","c":"medical"}]'::jsonb,
   true,'2026-10-30')
on conflict (source, key) do nothing;

-- Dedupe cursor: JSON {"<batchId>":"YYYY-MM-DD"} = the PHT day each unfinished
-- batch was last announced. '{}' = nothing announced yet.
insert into public.app_settings (key, value) values
  ('doc201.unfinished_import.notified','{}')
on conflict (key) do nothing;
