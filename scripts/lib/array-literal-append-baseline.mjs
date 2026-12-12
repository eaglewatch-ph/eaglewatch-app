// Historical bare-literal array appends — the debt ledger for
// `npm run lint:array-literal-append` (`scripts/check-array-literal-append.mjs`;
// the rule, the shape and the opt-out are in
// `scripts/lib/array-literal-append-matchers.mjs`).
//
// Counted per file, EXACTLY, and every entry is HISTORY: an applied migration
// records what ran and is not edited, so these stay. Nearly all are
// `problems := problems || 'sentence'` inside a postcondition DO block that only
// fires when a check FAILS — dormant landmines that CI replay never reached
// because every check passed. The exception is 20260514003000_detachment_shift_audit,
// where `changed text[] := changed || 'duty_ds_start'` sat in a live trigger and
// was fixed by 20260514003100 (array_append) — it is ledgered because the
// original text is still in the repo.
//
// The only edit this file wants is an entry going AWAY (a migration was
// deleted). A number going UP is a NEW bare append: write `format('…')` or
// `'…'::text`, or opt out in place with
// `-- array-literal-append-ok: <function> — <why>`. Never add a file here for new
// code. Regenerate with `--print-baseline`.
//
// These entries double as the guard's ANTI-BLINDNESS CONTROL: they are real text
// in real files, so a matcher that stopped matching would report FEWER than the
// baseline and fail — it cannot go blind and read as a clean run.
// Snapshot: 2026-10-16 (41 sites in 8 files).
export const BASELINE = {
  'supabase/migrations/20260514003000_detachment_shift_audit.sql': 4,
  'supabase/migrations/20260908010000_revoke_anon_on_employees_and_invoker_views.sql': 2,
  'supabase/migrations/20260908120000_employees_tier_c_prerequisites.sql': 8,
  'supabase/migrations/20260908130000_employees_column_grant_tier_c.sql': 8,
  'supabase/migrations/20260911130000_ci_delivery_status_admin_gate.sql': 7,
  'supabase/migrations/20260914153000_ci_stats_base_open_as_of.sql': 6,
  'supabase/migrations/20260915160000_ci_stats_series_client_id.sql': 2,
  'supabase/migrations/20261015120000_doc201_expired_history_snapshots.sql': 4,
}
