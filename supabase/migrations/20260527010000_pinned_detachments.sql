-- Adds pinned_detachments column to dashboard_user_prefs for the "My Sites" feature.
-- Stored as uuid[] (array) on the existing per-user prefs row.
-- Max length enforced in the server action (not the DB) so future revisions can change the cap without a migration.

alter table dashboard_user_prefs
add column if not exists pinned_detachments uuid[] not null default '{}';

-- Optional: a GIN index would let us quickly find "all users who pinned detachment X" — not needed for v1
-- but cheap to add if discovery cross-cuts come later. Skip for now.

comment on column dashboard_user_prefs.pinned_detachments is
  'Up to 10 detachment IDs the user has pinned. Surfaces in the Launchpad "My Sites" panel and as a filter on the detachments list. Cap enforced in pinDetachment server action.';
