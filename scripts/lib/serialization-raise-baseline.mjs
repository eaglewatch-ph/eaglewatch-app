// Historical retryable-SQLSTATE raises — the debt ledger for
// `npm run lint:serialization-raise` (`scripts/check-serialization-raise.mjs`;
// the shape and the opt-out are in `scripts/lib/serialization-raise-matchers.mjs`).
//
// Counted per file, EXACTLY, and these three are HISTORY: each is a
// `CREATE OR REPLACE` of `dar_save_entry_locked` that raised 40001 at the time
// it was written. An applied migration is a record of what ran and is not
// edited, so they stay. The FINAL state of that function — after
// 20260911090000 dropped and recreated it — raises nothing, which is the state
// that matters; measured on production 2026-09-11, no function in the database
// raises 40001 or 40P01.
//
// The only edit this file wants is an entry going AWAY (a migration was
// deleted). A number going UP is a NEW raise: return a conflict flag on a
// committed transaction instead, or opt out in place with
// `-- serialization-raise-ok: <function> — <why>`. Never add a file here for new
// code. Regenerate with `--print-baseline`.
//
// These three entries double as the guard's ANTI-BLINDNESS CONTROL: they are
// real `USING ERRCODE = '40001'` text in real files, so a matcher that stopped
// matching would report FEWER than the baseline and fail — it cannot go blind
// and read as a clean run. Snapshot: 2026-09-11.
export const BASELINE = {
  'supabase/migrations/20260529010110_dar_save_entry_rpc.sql': 1,
  'supabase/migrations/20260903100000_dar_save_entry_amend_on_submitted.sql': 1,
  'supabase/migrations/20260910090000_dar_save_entry_name_the_conflict_caller.sql': 1,
}
