## Schema changes — order of operations

1. Write the SQL migration into `supabase/migrations/<timestamp>_<name>.sql`
   — 14-digit timestamp (`YYYYMMDDHHMMSS`); split-form `YYYYMMDD_HHMMSS_`
   names collide on the version key and break the CI replay.
2. Production gets it only through the owner, never `supabase db push` (the prod
   ledger holds apply-stamps, so a push would replay hundreds of migrations).
   - **Auto-apply on** (`pipeline db-refs show`: `autoMigrations: true` for the live
     project): **the owner's "merge" of the PR is the go.** Once GitHub shows the PR
     merged (a merge-queue merge included), the `review` session that asked for the
     merge applies each migration file the PR added, in filename order, via
     `mcp__plugin_supabase_supabase__apply_migration` (`name` = file stem, `query` =
     the merge commit's bytes exactly), after a read-only "is it live?" check per
     file: a file already live (for example applied on a go before the merge) is
     skipped, never applied twice. "Live" means the merge commit's whole effect is
     in the database (function bodies, grants, constraints, not just that a table or
     column exists). A file only partly live, or with mixed or unclear evidence, is
     neither applied nor skipped: stop and report it to the owner. So is a file applied
     on a go before the merge and changed in a later review round. When the owner merges with their own
     `npm run merge`, the same post-merge pass is still owed: the session that built
     the PR (or one the owner points at it) runs it once the PR shows merged; more
     than 7 days after the merge it needs an explicit go. A file marked
     `-- pipeline: apply-after-deploy` (numbered after the PR's unmarked files) is
     applied once the merge commit's Production deploy has succeeded. A refusal or
     failure stops the remaining files and goes to the owner; it is never retried
     without a new go.
   - **An explicit owner go (one click) is still needed** for an apply BEFORE the
     merge: a migration the PR's code cannot run without (schema first, then
     consumers; or ship it in its own PR first). Also where auto-apply is off, for a
     retry after a failed apply, for data SQL, and for a file merged more than 7
     days ago.
   - Write the file to be applied verbatim: DO-wrap any top-level `DROP`, no
     literal `\uXXXX`. A prod dry run inside `begin; … rollback;` is optional and
     needs a go: use it for a hot or drifted function or a prod-keyed repair.
3. Verify the EFFECT read-only (`supabase db query --read-only --remote=<ref>`:
   `information_schema.columns`, `pg_constraint`, `pg_proc.prosrc`,
   `has_*_privilege` …), never the tool's `success` or the ledger. Never use
   `execute_sql` for reads on the live project (the guard allows only its fixed
   catalog look-ups there).
4. Update consumer code; `(supabase as any)` casts are fine while the
   generated `Database` type catches up.

**Prod-keyed data repairs must no-op off-prod.** CI replays every migration
from zero, so a repair that RAISEs when its target rows are missing kills
`supabase db reset` and takes the E2E suite dark (three times on main). Put a
zero-count early return ABOVE the assertion; **enforced by
`npm run lint:replay`** (opt-out `-- replay-ok: <why>`; if a script generates the
migration, fix the generator, not the .sql). `migration-replay.yml` then does
the real `db reset` on every PR touching migrations. → skill
`eaglewatch-db-changes` for the SQL shape, the live-catalog checks, RLS
proofs, RPC performance and the grant rules.

