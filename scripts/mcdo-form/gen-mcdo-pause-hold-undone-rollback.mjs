#!/usr/bin/env node
// replay-ok: Generator of hand-run rollback runbooks (never a migration), reads migration files only.
// scripts/mcdo-form/gen-mcdo-pause-hold-undone-rollback.mjs [--check] - generates the rollback runbooks of
//   20270108100600_mcdo_keep_unchanged_pick_held.sql (#2524): docs/runbooks/2027-01-08-mcdo-keep-unchanged-pick-held-rollback.sql
//     mcdo_apply_state_rules, mcdo_edit_roving_store, mcdo_save_store back to their 20261228100200_mcdo_roving_stores.sql bodies
//   20270112100500_mcdo_store_edit_keeps_unchanged.sql (#2722): docs/runbooks/2027-01-12-mcdo-store-edit-keeps-unchanged-rollback.sql
//     mcdo_apply_state_rules back to its 20270108100600 body (the held-ai_failed-only early return); mcdo_change_classification back to its 20261226100000 6-argument body (the 7-argument overload dropped)
//   20270108100700_mcdo_duplicate_rejections.sql (#2399): docs/runbooks/2027-01-08-mcdo-duplicate-rejections-rollback.sql
//     mcdo_clear_duplicate back to its 20261224100200_mcdo_clear_duplicate_keep_tier1.sql body and mcdo_import_apply_match back to its 20261224100000_mcdo_loose_duplicates.sql body (the table stays: it holds admin decisions and nothing reads it once the app is reverted)
//     (run it BEFORE docs/runbooks/2026-12-24-mcdo-clear-duplicate-keep-tier1-rollback.sql, whose precondition refuses while this migration is live; arms: scripts/sql-arms/20270114100100-mcdo-keep-tier1-rollback-order.mjs)
//   20270113100100_mcdo_loose_bulk_undo_not_a_rejection.sql (#2721): docs/runbooks/2027-01-13-mcdo-loose-bulk-undo-rollback.sql
//     mcdo_loose_undo_link back to its 20261224100100_mcdo_loose_duplicates_rpcs.sql 4-argument body (the 5-argument signature with p_preview_id dropped; the bulk undo records the pairs it undoes again, as 20270108100700 made it)
//   20270116100200_mcdo_roving_lock_order.sql (#2529 #2549 #2550 #2551 #2552): docs/runbooks/2027-01-16-mcdo-roving-lock-order-rollback.sql
//     mcdo_link_store, mcdo_unlink_store and mcdo_delete_stores back to their 20261228100200 bodies, mcdo_save_store back to its 20270108100600 body, the helper mcdo_lock_send_rows dropped.
//     ORDER IS ENFORCED IN SQL: this output refuses to run unless the 20270108100600-era bodies are live (run it BEFORE the 2027-01-08 rollback), and the 2027-01-08 output refuses to run while the helper exists.
//   20270118150000_mcdo_save_expected.sql (#2895): docs/runbooks/2027-01-18-mcdo-save-expected-rollback.sql
//     the 8-argument mcdo_save_store dropped, the 6-argument mcdo_save_store back to its 20270116100200 body (grants restated).
//     ORDER IS ENFORCED IN SQL: run it FIRST (before the 2027-01-16 lock-order rollback, whose output now refuses while the 8-argument save exists); roll the app back before it.
//   20270120110000_mcdo_import_commit.sql (#2866): docs/runbooks/2027-01-20-mcdo-import-commit-rollback.sql
//     mcdo_import_commit dropped, mcdo_store_imports.payload_rev and commit_attempt dropped (nothing else reads them until PR B2).
//     ORDER IS ENFORCED IN SQL: it refuses unless the function exists; roll the app back first (B2 calls it), run B2's fence rollback before it, and run it BEFORE the 2027-01-18 save-expected rollback.
//   20270120130000_mcdo_import_fence.sql (#2866 #3076): docs/runbooks/2027-01-20-mcdo-import-fence-rollback.sql
//     the fence trigger on mcdo_store_imports, its function and mcdo_import_revert dropped, mcdo_store_imports.revert_attempt dropped (the old app's multi-request confirm, revise and Undo work again).
//     ORDER IS ENFORCED IN SQL: it refuses unless the fence trigger exists; roll the app back first (B2 calls the revert function); run it BEFORE the 2027-01-20 import-commit rollback.
//     Roll-forward = apply 20270120130000 again, then the cutover again (fence, 15-minute drain, zero legacy previews), then redeploy B2.
//   20270122110200_mcdo_import_commit_audit_outbox.sql (#3152 #3012 #2967): docs/runbooks/2027-01-22-mcdo-import-commit-audit-rollback.sql + supabase/tests/mcdo_import_commit_audit_rollback.test.sql (its rehearsal)
//     the 12-argument mcdo_import_commit dropped and the 9-argument one of 20270120110000 restored (grants restated), the Undo trigger and its function dropped, the six outbox columns dropped.
//     ORDER IS ENFORCED IN SQL: it takes an ACCESS EXCLUSIVE lock on mcdo_store_imports first (5 s lock_timeout) and refuses (P0001) while any notice is still owed; the 2027-01-20 fence rollback refuses while the 12-argument function exists.
//     Run it BEFORE the 2027-01-20 fence rollback; the 2027-01-20 import-commit rollback then finds the restored 9-argument function it needs.
// from the files that define the PRE-migration bodies, never typed by hand. Same signatures: grants stay, restated. Every body keeps its own SET clause (h33).
// --check exits 1 when a committed runbook differs from what the sources generate.
// LOCK TIMEOUT (#201). The runbooks are hand-run, and `psql -f` without a begin; is autocommit: a top-level `set local lock_timeout` then only warns and the DDL below it
// (drop trigger, alter table, create or replace function) waits for its ACCESS EXCLUSIVE lock without a bound while the McDo pages queue behind it. So a top-level
// statement is the SESSION-level `set lock_timeout = '5s';` (in force under autocommit and inside begin; ... commit;), undone by a closing `reset lock_timeout;` so a
// committed run does not leave the operator's connection with a 5 s limit (a rolled-back dry run undoes the SET with the rollback). A lock taken by a standalone LOCK
// TABLE would need the same session-level SET before it; the audit runbook instead takes its locks INSIDE DO blocks, each with its own `set local lock_timeout` (the DO
// block is its own transaction under autocommit), and has no top-level SET. The unit test lib/mcdo-stores/__tests__/roving-rollback-runbook.test.ts pins both forms.
// EXECUTION: every header tells the owner to run the file as one transaction that stops at the first error (--single-transaction with ON_ERROR_STOP=1). Without that a
// timed-out drop trigger leaves the later statements (the function bodies) to run on in autocommit and strand the DB half rolled back. The session SET and the closing RESET both
// work inside that transaction (an error rolls the SET back with everything else).
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const MIG = (f) => readFileSync(join(ROOT, 'supabase', 'migrations', f), 'utf8').split('\n')

/** The LAST `create [or replace] function public.<name>(` ... `$fn$;` block of a migration file, as a create-or-replace (the pre-image body). */
function extract(file, name, { markerOk = false } = {}) {
  const lines = MIG(file)
  const re = new RegExp(`^create (?:or replace )?function public\\.${name}\\(`, 'i')
  let start = -1
  for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) start = i
  if (start < 0) throw new Error(`gen-mcdo-pause-hold-undone-rollback: ${name} not found in ${file}`)
  let end = -1
  for (let i = start; i < lines.length; i++) if (lines[i].trim() === '$fn$;') { end = i; break }
  if (end < 0) throw new Error(`gen-mcdo-pause-hold-undone-rollback: no end for ${name} in ${file}`)
  const body = lines.slice(start, end + 1).join('\n').replace(/^create function/i, 'create or replace function')
  if (!/set search_path = public, pg_temp/i.test(body)) throw new Error(`gen-mcdo-pause-hold-undone-rollback: ${name} lost its search_path pin`)
  if (markerOk ? /mcdo_duplicate_rejections|r\.chain_group is not distinct from v_group/.test(body) : /app\.mcdo_store_edit|mcdo_duplicate_rejections/.test(body)) throw new Error(`gen-mcdo-pause-hold-undone-rollback: the pre-image of ${name} already has the store-edit marker or the rejection check`)
  return body
}

const ROVING = '20261228100200_mcdo_roving_stores.sql'
const FUNCS = [
  ['mcdo_apply_state_rules', 'public.mcdo_apply_state_rules(uuid, text, boolean, boolean, boolean, uuid)'],
  ['mcdo_edit_roving_store', 'public.mcdo_edit_roving_store(uuid, uuid, uuid, boolean, uuid)'],
  ['mcdo_save_store', 'public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid)'],
]
const pick = FUNCS.map(([name, sig]) => `-- pre-image (${ROVING})
${extract(ROVING, name)}
revoke all on function ${sig} from public, anon, authenticated;
grant execute on function ${sig} to service_role;
`).join('\n')

const pickText = `-- ROLLBACK for 20270108100600_mcdo_keep_unchanged_pick_held.sql (issue #2524). GENERATED by scripts/mcdo-form/gen-mcdo-pause-hold-undone-rollback.mjs: fix the generator,
-- never this file. Hand-run by the owner on prod (never \`supabase db push\`), run as ONE transaction that stops at the first error: \`psql --single-transaction -v ON_ERROR_STOP=1 -f <this file>\` (never a plain \`psql -f\`: it is autocommit and goes on after an error). Dry run first: \`{ echo "begin;"; cat <this file>; echo "rollback;"; } | psql -v ON_ERROR_STOP=1\`.
-- Effect: mcdo_apply_state_rules, mcdo_edit_roving_store and mcdo_save_store are back to their 20261228100200 bodies: a list edit or a store save again resets
-- EVERY unlocked report of the posts it touches (hold_reasons cleared, ai_failures 0), a report held ai_failed included. Same signatures: grants stay, restated.
-- ORDER: newest first. If 20270116100200_mcdo_roving_lock_order.sql is live, run docs/runbooks/2027-01-16-mcdo-roving-lock-order-rollback.sql FIRST, then, if 20270112100500_mcdo_store_edit_keeps_unchanged.sql
-- is live, docs/runbooks/2027-01-12-mcdo-store-edit-keeps-unchanged-rollback.sql (then roll forward 20270108100600, 20270112100500 and 20270116100200 again, in that order, if a later rollback is undone).
-- This file refuses to run while mcdo_lock_send_rows exists (the lock-order save body calls it) or while the 7-argument mcdo_change_classification of 20270112100500 exists.

set lock_timeout = '5s';

do $guard$
begin
  if to_regprocedure('public.mcdo_lock_send_rows(uuid[])') is not null then
    raise exception 'run docs/runbooks/2027-01-16-mcdo-roving-lock-order-rollback.sql first; roll forward 20270108100600, 20270112100500 then 20270116100200' using errcode = 'P0001';
  end if;
  if to_regprocedure('public.mcdo_change_classification(uuid,uuid,text,text,text,uuid,uuid[])') is not null then
    raise exception 'run docs/runbooks/2027-01-12-mcdo-store-edit-keeps-unchanged-rollback.sql first; roll forward 20270108100600, 20270112100500 then 20270116100200' using errcode = 'P0001';
  end if;
end
$guard$;

${pick}
do $rb$
declare
  v_oid oid;
begin
  foreach v_oid in array array[to_regprocedure('public.mcdo_apply_state_rules(uuid,text,boolean,boolean,boolean,uuid)'),
                               to_regprocedure('public.mcdo_edit_roving_store(uuid,uuid,uuid,boolean,uuid)'),
                               to_regprocedure('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid)')] loop
    if v_oid is null
       or exists (select 1 from pg_proc where oid = v_oid and prosrc like '%app.mcdo_store_edit%')
       or has_function_privilege('anon', v_oid, 'execute') or has_function_privilege('authenticated', v_oid, 'execute')
       or not has_function_privilege('service_role', v_oid, 'execute') then
      raise exception 'mcdo keep unchanged pick rollback postconditions failed' using errcode = 'P0001';
    end if;
  end loop;
end
$rb$;

reset lock_timeout;
`

const HELD = '20270108100600_mcdo_keep_unchanged_pick_held.sql'
const APPLY_RULES_SIG = 'public.mcdo_apply_state_rules(uuid, text, boolean, boolean, boolean, uuid)'
const FRANCHISE = '20261226100000_mcdo_franchise.sql'
const CHANGE_OLD_SIG = 'public.mcdo_change_classification(uuid, uuid, text, text, text, uuid)'
const keepsText = `-- ROLLBACK for 20270112100500_mcdo_store_edit_keeps_unchanged.sql (issue #2722). GENERATED by scripts/mcdo-form/gen-mcdo-pause-hold-undone-rollback.mjs: fix the generator,
-- never this file. Hand-run by the owner on prod (never \`supabase db push\`), run as ONE transaction that stops at the first error: \`psql --single-transaction -v ON_ERROR_STOP=1 -f <this file>\` (never a plain \`psql -f\`: it is autocommit and goes on after an error). Dry run first: \`{ echo "begin;"; cat <this file>; echo "rollback;"; } | psql -v ON_ERROR_STOP=1\`.
-- Effect: mcdo_apply_state_rules is back to its 20270108100600 body: during a store edit only a report held ai_failed (with a different, still-valid pick) is left alone;
-- any other unlocked report of the post is reset to received again (an admin's "send without tidy-up" is undone by the next store edit). Same signature: grants stay, restated.
-- mcdo_change_classification loses its p_seen_stores parameter: the 7-argument overload is dropped and the 6-argument one of 20261226100000 is back (the Reconcile card's
-- list check is gone: deploy the reverted app first, the current app passes the extra argument).

set lock_timeout = '5s';

-- pre-image (${HELD})
${extract(HELD, 'mcdo_apply_state_rules', { markerOk: true })}
revoke all on function ${APPLY_RULES_SIG} from public, anon, authenticated;
grant execute on function ${APPLY_RULES_SIG} to service_role;

do $drop$ begin
  drop function if exists public.mcdo_change_classification(uuid, uuid, text, text, text, uuid, uuid[]);
end $drop$;

-- pre-image (${FRANCHISE})
${extract(FRANCHISE, 'mcdo_change_classification')}
revoke execute on function ${CHANGE_OLD_SIG} from public, anon, authenticated;
grant execute on function ${CHANGE_OLD_SIG} to service_role;

do $rb$
declare
  v_oid oid := to_regprocedure('public.mcdo_apply_state_rules(uuid,text,boolean,boolean,boolean,uuid)');
begin
  if v_oid is null or (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mcdo_apply_state_rules') <> 1
     or not exists (select 1 from pg_proc where oid = v_oid and prosecdef and prosrc like '%app.mcdo_store_edit%')
     or exists (select 1 from pg_proc where oid = v_oid and prosrc like '%r.chain_group is not distinct from v_group%')
     or has_function_privilege('anon', v_oid, 'execute') or has_function_privilege('authenticated', v_oid, 'execute')
     or not has_function_privilege('service_role', v_oid, 'execute') then
    raise exception 'mcdo store edit keeps unchanged rollback postconditions failed' using errcode = 'P0001';
  end if;
  if to_regprocedure('public.mcdo_change_classification(uuid,uuid,text,text,text,uuid)') is null
     or to_regprocedure('public.mcdo_change_classification(uuid,uuid,text,text,text,uuid,uuid[])') is not null
     or has_function_privilege('anon', 'public.mcdo_change_classification(uuid,uuid,text,text,text,uuid)', 'execute')
     or has_function_privilege('authenticated', 'public.mcdo_change_classification(uuid,uuid,text,text,text,uuid)', 'execute')
     or not has_function_privilege('service_role', 'public.mcdo_change_classification(uuid,uuid,text,text,text,uuid)', 'execute') then
    raise exception 'mcdo store edit keeps unchanged rollback postconditions failed: mcdo_change_classification' using errcode = 'P0001';
  end if;
end
$rb$;

reset lock_timeout;
`

const KEEP = '20261224100200_mcdo_clear_duplicate_keep_tier1.sql'
const LOOSE = '20261224100000_mcdo_loose_duplicates.sql'
const APPLY_SIG = 'public.mcdo_import_apply_match(uuid, text, integer, text, uuid, uuid, text, text)'
const clearText = `-- ROLLBACK for 20270108100700_mcdo_duplicate_rejections.sql (issue #2399). GENERATED by scripts/mcdo-form/gen-mcdo-pause-hold-undone-rollback.mjs: fix the generator,
-- never this file. Hand-run by the owner on prod (never \`supabase db push\`), run as ONE transaction that stops at the first error: \`psql --single-transaction -v ON_ERROR_STOP=1 -f <this file>\` (never a plain \`psql -f\`: it is autocommit and goes on after an error). Dry run first: \`{ echo "begin;"; cat <this file>; echo "rollback;"; } | psql -v ON_ERROR_STOP=1\`.
-- Effect: the undone-row and refuse-link triggers and their functions are dropped, mcdo_clear_duplicate is back to its 20261224100200 body (it no longer records the cleared pair) and mcdo_import_apply_match to its 20261224100000 body (it no longer refuses a recorded pair). The table mcdo_duplicate_rejections STAYS (nothing reads it
-- once the app is reverted; the pairs it holds are decisions an admin made and a roll-forward re-uses them). Revert the app deploy first: the reverted preview does
-- not read the table. Same signature: grants stay, restated below.
-- ORDER: run this FIRST, before docs/runbooks/2027-01-13-mcdo-loose-bulk-undo-rollback.sql, docs/runbooks/2026-12-24-mcdo-clear-duplicate-keep-tier1-rollback.sql and docs/runbooks/2026-12-24-mcdo-loose-duplicates-rollback.sql:
-- the last two refuse while this migration is live (the full one would leave the triggers dropped here behind, and this runbook cannot repair that afterwards).

set lock_timeout = '5s';

drop trigger if exists mcdo_import_rows_undone_rejection on public.mcdo_form_import_rows;
drop function if exists public.mcdo_import_row_undone_rejection();
drop trigger if exists mcdo_import_rows_refuse_rejected_link on public.mcdo_form_import_rows;
drop function if exists public.mcdo_import_row_refuse_rejected_link();

-- pre-image (${KEEP})
${extract(KEEP, 'mcdo_clear_duplicate')}
revoke all on function public.mcdo_clear_duplicate(uuid, integer, uuid, text, text) from public, anon, authenticated;
grant execute on function public.mcdo_clear_duplicate(uuid, integer, uuid, text, text) to service_role;

-- pre-image (${LOOSE})
${extract(LOOSE, 'mcdo_import_apply_match')}
revoke all on function ${APPLY_SIG} from public, anon, authenticated;
grant execute on function ${APPLY_SIG} to service_role;

do $rb$
declare
  v_oid oid := to_regprocedure('public.mcdo_clear_duplicate(uuid,integer,uuid,text,text)');
  v_apply oid := to_regprocedure('public.mcdo_import_apply_match(uuid,text,integer,text,uuid,uuid,text,text)');
begin
  if v_apply is null or (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mcdo_import_apply_match') <> 1
     or exists (select 1 from pg_proc where oid = v_apply and prosrc like '%mcdo_duplicate_rejections%')
     or has_function_privilege('anon', v_apply, 'execute') or has_function_privilege('authenticated', v_apply, 'execute')
     or not has_function_privilege('service_role', v_apply, 'execute') then
    raise exception 'mcdo duplicate rejections rollback postconditions failed: mcdo_import_apply_match' using errcode = 'P0001';
  end if;
  if exists (select 1 from pg_trigger where tgrelid = 'public.mcdo_form_import_rows'::regclass and tgname in ('mcdo_import_rows_undone_rejection', 'mcdo_import_rows_refuse_rejected_link'))
     or to_regprocedure('public.mcdo_import_row_undone_rejection()') is not null or to_regprocedure('public.mcdo_import_row_refuse_rejected_link()') is not null then
    raise exception 'mcdo duplicate rejections rollback postconditions failed: undone trigger' using errcode = 'P0001';
  end if;
  if v_oid is null or (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mcdo_clear_duplicate') <> 1
     or exists (select 1 from pg_proc where oid = v_oid and prosrc like '%mcdo_duplicate_rejections%')
     or has_function_privilege('anon', v_oid, 'execute') or has_function_privilege('authenticated', v_oid, 'execute')
     or not has_function_privilege('service_role', v_oid, 'execute') then
    raise exception 'mcdo duplicate rejections rollback postconditions failed' using errcode = 'P0001';
  end if;
end
$rb$;

reset lock_timeout;
`

const RPCS = '20261224100100_mcdo_loose_duplicates_rpcs.sql'
const UNDO_SIG = 'public.mcdo_loose_undo_link(uuid, text, uuid, uuid)'
const UNDO_SIG5 = 'public.mcdo_loose_undo_link(uuid, text, uuid, uuid, uuid)'
const undoText = `-- ROLLBACK for 20270113100100_mcdo_loose_bulk_undo_not_a_rejection.sql (issue #2721). GENERATED by scripts/mcdo-form/gen-mcdo-pause-hold-undone-rollback.mjs: fix the generator,
-- never this file. Hand-run by the owner on prod (never \`supabase db push\`), run as ONE transaction that stops at the first error: \`psql --single-transaction -v ON_ERROR_STOP=1 -f <this file>\` (never a plain \`psql -f\`: it is autocommit and goes on after an error). Dry run first: \`{ echo "begin;"; cat <this file>; echo "rollback;"; } | psql -v ON_ERROR_STOP=1\`.
-- Effect: mcdo_loose_undo_link is back to its 20261224100100 body: the bulk undo of an import's loose links records every pair it undoes in mcdo_duplicate_rejections again
-- (through mcdo_clear_duplicate and the undone trigger), so the preview never proposes those pairs again. Pairs already removed or recorded stay as they are. The 5-argument signature
-- (p_preview_id) is dropped and the 4-argument one restored with its grants. Run it AFTER the app that sends p_preview_id is rolled back (that app's call would find no such function).

set lock_timeout = '5s';

do $drop$
begin
  execute 'drop function if exists ${UNDO_SIG5}';
end
$drop$;

-- pre-image (${RPCS})
${extract(RPCS, 'mcdo_loose_undo_link')}
revoke all on function ${UNDO_SIG} from public, anon, authenticated;
grant execute on function ${UNDO_SIG} to service_role;

do $rb$
declare
  v_oid oid := to_regprocedure('public.mcdo_loose_undo_link(uuid,text,uuid,uuid)');
begin
  if v_oid is null or (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mcdo_loose_undo_link') <> 1
     or to_regprocedure('public.mcdo_loose_undo_link(uuid,text,uuid,uuid,uuid)') is not null
     or exists (select 1 from pg_proc where oid = v_oid and prosrc like '%mcdo_duplicate_rejections%')
     or not exists (select 1 from pg_proc where oid = v_oid and prosecdef)
     or has_function_privilege('anon', v_oid, 'execute') or has_function_privilege('authenticated', v_oid, 'execute')
     or not has_function_privilege('service_role', v_oid, 'execute') then
    raise exception 'mcdo loose bulk undo rollback postconditions failed' using errcode = 'P0001';
  end if;
end
$rb$;

reset lock_timeout;
`

const SAVE8_SIG = 'public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid, uuid, boolean)'
const LOCKORDER_SIGS = {
  save: 'public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid)',
  link: 'public.mcdo_link_store(uuid, uuid, uuid, boolean)',
  unlink: 'public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz, jsonb)',
  del: 'public.mcdo_delete_stores(uuid[])',
}
const lockOrderText = `-- ROLLBACK for 20270116100200_mcdo_roving_lock_order.sql (issues #2529 #2549 #2550 #2551 #2552). GENERATED by scripts/mcdo-form/gen-mcdo-pause-hold-undone-rollback.mjs: fix the generator,
-- never this file. Hand-run by the owner on prod (never \`supabase db push\`), run as ONE transaction that stops at the first error: \`psql --single-transaction -v ON_ERROR_STOP=1 -f <this file>\` (never a plain \`psql -f\`: it is autocommit and goes on after an error). Dry run first: \`{ echo "begin;"; cat <this file>; echo "rollback;"; } | psql -v ON_ERROR_STOP=1\`.
-- Effect: mcdo_link_store, mcdo_unlink_store and mcdo_delete_stores are back to their 20261228100200 bodies (no post lock before the store writes, the listed stores key-shared
-- after the unlink's own store, one unordered delete); mcdo_save_store is back to its 20270108100600 body (two re-decisions of a linked post's reports, no client re-check after
-- the posts lock); the helper mcdo_lock_send_rows is dropped. Same signatures: grants stay, restated. The app keeps working (its 40P01 retry only matters while the old bodies are live).
-- ORDER: newest first. If 20270118150000_mcdo_save_expected.sql is live, run docs/runbooks/2027-01-18-mcdo-save-expected-rollback.sql before this file (the guard below refuses while the 8-argument mcdo_save_store exists). Run THIS file before docs/runbooks/2027-01-12-mcdo-store-edit-keeps-unchanged-rollback.sql, docs/runbooks/2027-01-08-mcdo-keep-unchanged-pick-held-rollback.sql
-- and docs/runbooks/2026-12-28-mcdo-roving-rollback.sql. It refuses to run once the 2027-01-08 rollback has been run (the guard below): roll 20270108100600 forward again first.

set lock_timeout = '5s';

do $guard$
begin
  if to_regprocedure('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)') is not null then
    raise exception 'run docs/runbooks/2027-01-18-mcdo-save-expected-rollback.sql first (20270118150000 is live: the 8-argument mcdo_save_store is the live one); this rollback expects the 6-argument save of 20270116100200' using errcode = 'P0001';
  end if;
  if not exists (select 1 from pg_proc where oid = to_regprocedure('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid)') and prosrc like '%app.mcdo_store_edit%') then
    raise exception 'run the roll-forward of 20270108100600_mcdo_keep_unchanged_pick_held.sql first: this rollback restores the 20270108100600 body of mcdo_save_store and must run BEFORE docs/runbooks/2027-01-08-mcdo-keep-unchanged-pick-held-rollback.sql' using errcode = 'P0001';
  end if;
end
$guard$;

-- pre-image (${ROVING})
${extract(ROVING, 'mcdo_link_store')}
revoke all on function ${LOCKORDER_SIGS.link} from public, anon, authenticated;
grant execute on function ${LOCKORDER_SIGS.link} to service_role;

-- pre-image (${ROVING})
${extract(ROVING, 'mcdo_unlink_store')}
revoke all on function ${LOCKORDER_SIGS.unlink} from public, anon, authenticated;
grant execute on function ${LOCKORDER_SIGS.unlink} to service_role;

-- pre-image (${ROVING}): language sql again, no lock_timeout (CREATE OR REPLACE replaces the SET clauses)
${extract(ROVING, 'mcdo_delete_stores')}
revoke all on function ${LOCKORDER_SIGS.del} from public, anon, authenticated;
grant execute on function ${LOCKORDER_SIGS.del} to service_role;

-- pre-image (${HELD})
${extract(HELD, 'mcdo_save_store', { markerOk: true })}
revoke all on function ${LOCKORDER_SIGS.save} from public, anon, authenticated;
grant execute on function ${LOCKORDER_SIGS.save} to service_role;

do $drop$ begin
  drop function if exists public.mcdo_lock_send_rows(uuid[]);
end $drop$;

do $rb$
declare
  v_oid oid;
begin
  if to_regprocedure('public.mcdo_lock_send_rows(uuid[])') is not null then
    raise exception 'mcdo roving lock order rollback postconditions failed: the helper is still there' using errcode = 'P0001';
  end if;
  foreach v_oid in array array[to_regprocedure('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid)'), to_regprocedure('public.mcdo_link_store(uuid,uuid,uuid,boolean)'),
                               to_regprocedure('public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)'), to_regprocedure('public.mcdo_delete_stores(uuid[])')] loop
    if v_oid is null
       or exists (select 1 from pg_proc where oid = v_oid and (prosrc like '%mcdo_lock_send_rows%' or prosrc like '%v_locked%' or prosrc like '%v_union%'))
       or has_function_privilege('anon', v_oid, 'execute') or has_function_privilege('authenticated', v_oid, 'execute')
       or exists (select 1 from pg_proc q, aclexplode(q.proacl) a where q.oid = v_oid and a.grantee = 0)
       or not has_function_privilege('service_role', v_oid, 'execute') then
      raise exception 'mcdo roving lock order rollback postconditions failed' using errcode = 'P0001';
    end if;
  end loop;
  if (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname in ('mcdo_save_store', 'mcdo_link_store', 'mcdo_unlink_store', 'mcdo_delete_stores')) <> 4 then
    raise exception 'mcdo roving lock order rollback postconditions failed: an overload exists' using errcode = 'P0001';
  end if;
  if not exists (select 1 from pg_proc where oid = to_regprocedure('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid)') and prosrc like '%app.mcdo_store_edit%') then
    raise exception 'mcdo roving lock order rollback postconditions failed: the 20270108100600 save body is not back' using errcode = 'P0001';
  end if;
  if not exists (select 1 from pg_proc p join pg_language l on l.oid = p.prolang where p.oid = to_regprocedure('public.mcdo_delete_stores(uuid[])') and l.lanname = 'sql' and p.proconfig is not distinct from array['search_path=public, pg_temp']) then
    raise exception 'mcdo roving lock order rollback postconditions failed: mcdo_delete_stores is not the 20261228100200 body' using errcode = 'P0001';
  end if;
end
$rb$;

reset lock_timeout;
`

const LOCKMIG = '20270116100200_mcdo_roving_lock_order.sql'
const saveExpectedText = `-- ROLLBACK for 20270118150000_mcdo_save_expected.sql (issue #2895). GENERATED by scripts/mcdo-form/gen-mcdo-pause-hold-undone-rollback.mjs: fix the generator,
-- never this file. Hand-run by the owner on prod (never \`supabase db push\`), run as ONE transaction that stops at the first error: \`psql --single-transaction -v ON_ERROR_STOP=1 -f <this file>\` (never a plain \`psql -f\`: it is autocommit and goes on after an error). Dry run first: \`{ echo "begin;"; cat <this file>; echo "rollback;"; } | psql -v ON_ERROR_STOP=1\`.
-- Effect: the 8-argument mcdo_save_store is dropped and the 6-argument one is back with its 20270116100200 body (no expected-prior-post check: two editors changing one store's link
-- can again overwrite each other), grants restated.
-- ORDER: run this file FIRST, before docs/runbooks/2027-01-16-mcdo-roving-lock-order-rollback.sql (that one refuses while the 8-argument save exists), and roll the APP back before it:
-- the new app sends p_expected_detachment_id / p_check_expected, which this file removes. It refuses to run unless the 8-argument save exists.

set lock_timeout = '5s';

do $guard$
begin
  if to_regprocedure('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)') is null then
    raise exception 'the 8-argument mcdo_save_store does not exist: 20270118150000 is not live, there is nothing to roll back' using errcode = 'P0001';
  end if;
end
$guard$;

do $drop$
begin
  execute 'drop function if exists ${SAVE8_SIG}';
end
$drop$;

-- pre-image (${LOCKMIG})
${extract(LOCKMIG, 'mcdo_save_store', { markerOk: true })}
revoke all on function ${LOCKORDER_SIGS.save} from public, anon, authenticated;
grant execute on function ${LOCKORDER_SIGS.save} to service_role;

do $rb$
declare
  v_oid oid := to_regprocedure('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid)');
begin
  if v_oid is null or (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mcdo_save_store') <> 1
     or exists (select 1 from pg_proc where oid = v_oid and (prosrc like '%p_check_expected%' or prosrc not like '%mcdo_lock_send_rows%'))
     or not exists (select 1 from pg_proc p, unnest(p.proconfig) c where p.oid = v_oid and c = 'search_path=public, pg_temp')
     or not exists (select 1 from pg_proc p, unnest(p.proconfig) c where p.oid = v_oid and c = 'lock_timeout=5s')
     or exists (select 1 from pg_proc where oid = v_oid and prosecdef)
     or has_function_privilege('anon', v_oid, 'execute') or has_function_privilege('authenticated', v_oid, 'execute')
     or exists (select 1 from pg_proc q, aclexplode(q.proacl) a where q.oid = v_oid and a.grantee = 0)
     or not has_function_privilege('service_role', v_oid, 'execute') then
    raise exception 'mcdo save expected rollback postconditions failed' using errcode = 'P0001';
  end if;
end
$rb$;

reset lock_timeout;
`

const IMPORT_COMMIT_SIG = 'public.mcdo_import_commit(uuid, uuid, integer, uuid, jsonb, jsonb, jsonb, jsonb, jsonb)'
const importCommitText = `-- ROLLBACK for 20270120110000_mcdo_import_commit.sql (issue #2866). GENERATED by scripts/mcdo-form/gen-mcdo-pause-hold-undone-rollback.mjs: fix the generator,
-- never this file. Hand-run by the owner on prod (never \`supabase db push\`), run as ONE transaction that stops at the first error: \`psql --single-transaction -v ON_ERROR_STOP=1 -f <this file>\` (never a plain \`psql -f\`: it is autocommit and goes on after an error). Dry run first: \`{ echo "begin;"; cat <this file>; echo "rollback;"; } | psql -v ON_ERROR_STOP=1\`.
-- Effect: mcdo_import_commit is dropped, and mcdo_store_imports.payload_rev and commit_attempt are dropped (the old app reads neither: the import confirm is the multi-request one again).
-- ORDER: roll the APP back FIRST (the import-commit PR B2 calls this function; without it a confirm fails), and run B2's fence rollback before this file. Run this file BEFORE
-- docs/runbooks/2027-01-18-mcdo-save-expected-rollback.sql. It refuses to run unless the function exists.

set lock_timeout = '5s';

do $guard$
begin
  if to_regprocedure('public.mcdo_import_commit(uuid,uuid,integer,uuid,jsonb,jsonb,jsonb,jsonb,jsonb)') is null then
    raise exception 'mcdo_import_commit does not exist: 20270120110000 is not live, there is nothing to roll back' using errcode = 'P0001';
  end if;
end
$guard$;

do $drop$
begin
  execute 'drop function if exists ${IMPORT_COMMIT_SIG}';
end
$drop$;

alter table public.mcdo_store_imports drop column if exists payload_rev, drop column if exists commit_attempt;

do $rb$
begin
  if to_regprocedure('public.mcdo_import_commit(uuid,uuid,integer,uuid,jsonb,jsonb,jsonb,jsonb,jsonb)') is not null
     or exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mcdo_import_commit')
     or exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'mcdo_store_imports' and column_name in ('payload_rev', 'commit_attempt')) then
    raise exception 'mcdo import commit rollback postconditions failed' using errcode = 'P0001';
  end if;
end
$rb$;

reset lock_timeout;
`

const AUDIT_MIG = '20270122110200_mcdo_import_commit_audit_outbox.sql'
const COMMIT12_REG = 'public.mcdo_import_commit(uuid,uuid,integer,uuid,jsonb,jsonb,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)'
const COMMIT12_SIG = 'public.mcdo_import_commit(uuid, uuid, integer, uuid, jsonb, jsonb, jsonb, jsonb, jsonb, uuid, jsonb, jsonb)'
const COMMIT9_REG = 'public.mcdo_import_commit(uuid,uuid,integer,uuid,jsonb,jsonb,jsonb,jsonb,jsonb)'
const FENCE_ORDER_MSG = 'run docs/runbooks/2027-01-22-mcdo-import-commit-audit-rollback.sql first: the 12-argument mcdo_import_commit still exists'
const FENCE_GUARD = `do $guard$
begin
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.mcdo_store_imports'::regclass and t.tgname = 'mcdo_store_imports_fence_trg' and not t.tgisinternal) then
    raise exception 'the import fence trigger does not exist: 20270120130000 is not live, there is nothing to roll back' using errcode = 'P0001';
  end if;
  if to_regprocedure('${COMMIT12_REG}') is not null then
    raise exception '${FENCE_ORDER_MSG}' using errcode = 'P0001';
  end if;
end
$guard$;`

const fenceRollbackText = `-- ROLLBACK for 20270120130000_mcdo_import_fence.sql (issues #2866, #3076). GENERATED by scripts/mcdo-form/gen-mcdo-pause-hold-undone-rollback.mjs: fix the generator,
-- never this file. Hand-run by the owner on prod (never \`supabase db push\`), run as ONE transaction that stops at the first error: \`psql --single-transaction -v ON_ERROR_STOP=1 -f <this file>\` (never a plain \`psql -f\`: it is autocommit and goes on after an error). Dry run first: \`{ echo "begin;"; cat <this file>; echo "rollback;"; } | psql -v ON_ERROR_STOP=1\`.
-- Effect: the fence trigger on mcdo_store_imports, its function mcdo_store_imports_fence and mcdo_import_revert are dropped, and mcdo_store_imports.revert_attempt is dropped (the old app does not read it). The OLD app's multi-request confirm (pre-image save, store
-- writes, status write), its Revise and its Undo work again; nothing changes in the data.
-- ORDER: roll the APP back FIRST (PR B2's Undo calls mcdo_import_revert and its confirm assumes the fence; with the fence gone an old-version request is no longer refused).
-- Run this file BEFORE docs/runbooks/2027-01-20-mcdo-import-commit-rollback.sql. It refuses to run unless the fence trigger exists, and (since 20270122110200) while the 12-argument
-- mcdo_import_commit exists: run docs/runbooks/2027-01-22-mcdo-import-commit-audit-rollback.sql first.
-- ROLL-FORWARD: apply 20270120130000_mcdo_import_fence.sql again, repeat the cutover (the fence is back, wait 15 minutes for any old confirm to finish, then
--   select count(*) from public.mcdo_store_imports where status = 'preview' and pre_image is not null  =  0, and no import Undo started or in flight on the old app
--   across the switch (admins reload the Import page): an old-app Undo is not stopped by the fence), and only then redeploy B2.

set lock_timeout = '5s';

${FENCE_GUARD}

do $drop$
begin
  execute 'drop trigger if exists mcdo_store_imports_fence_trg on public.mcdo_store_imports';
  execute 'drop function if exists public.mcdo_store_imports_fence()';
  execute 'drop function if exists public.mcdo_import_revert(uuid, uuid, uuid, jsonb)';
  execute 'alter table public.mcdo_store_imports drop column if exists revert_attempt';
end
$drop$;

do $rb$
begin
  if exists (select 1 from pg_trigger t where t.tgrelid = 'public.mcdo_store_imports'::regclass and t.tgname = 'mcdo_store_imports_fence_trg')
     or exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname in ('mcdo_store_imports_fence', 'mcdo_import_revert'))
     or exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'mcdo_store_imports' and column_name = 'revert_attempt') then
    raise exception 'mcdo import fence rollback postconditions failed' using errcode = 'P0001';
  end if;
end
$rb$;

reset lock_timeout;
`

const AUDIT_COLS = ['notices', 'notices_done', 'notices_emailed', 'notices_claim', 'notices_claimed_at', 'notices_sent_at']
const auditSteps = {
  // The first lock is taken INSIDE the guard block, after its own SET LOCAL: a top-level LOCK TABLE outside a transaction block raises 25P01 under plain
  // `psql -f` (autocommit), and a session-level SET would outlive COMMIT and leave the operator's connection with a 5 s lock_timeout. SET LOCAL inside the DO block
  // bounds the wait in both modes (the block is its own transaction under autocommit) and is undone with it; inside begin; ... commit; the lock is held to COMMIT.
  guard: `do $guard$
declare
  v_owed integer;
begin
  set local lock_timeout = '5s';
  lock table public.mcdo_store_imports in access exclusive mode;
  if to_regprocedure('${COMMIT12_REG}') is null then
    raise exception 'the 12-argument mcdo_import_commit does not exist: 20270122110200 is not live, there is nothing to roll back' using errcode = 'P0001';
  end if;
  select count(*) into v_owed from public.mcdo_store_imports where notices is not null and notices_sent_at is null;
  if v_owed > 0 then
    raise exception 'mcdo import notices are still owed: % row(s); let the sweep deliver them (or redeploy the new app), then run this file again', v_owed using errcode = 'P0001';
  end if;
end
$guard$;`,
  // The owed-notice count is re-checked INSIDE the drop block (same statement as the drops): a run outside one transaction (plain psql -f) that
  // survives a failed lock or guard still cannot drop the columns while a notice is owed. The lock is taken AGAIN here: under autocommit the
  // guard block's lock is released when that block ends, and the count alone (ACCESS SHARE) would read 0 while an uncommitted Confirm has written notices.
  // Its own SET LOCAL: this DO block is its own transaction under autocommit, so the timeout is in force for exactly this lock, whatever ran before.
  drop: `do $drop$
declare
  v_owed integer;
begin
  set local lock_timeout = '5s';
  lock table public.mcdo_store_imports in access exclusive mode;
  select count(*) into v_owed from public.mcdo_store_imports where notices is not null and notices_sent_at is null;
  if v_owed > 0 then
    raise exception 'mcdo import notices are still owed: % row(s); let the sweep deliver them (or redeploy the new app), then run this file again', v_owed using errcode = 'P0001';
  end if;
  execute 'drop function if exists ${COMMIT12_SIG}';
  execute 'drop trigger if exists mcdo_store_imports_notices_on_revert_trg on public.mcdo_store_imports';
  execute 'drop function if exists public.mcdo_store_imports_notices_on_revert()';
  execute 'alter table public.mcdo_store_imports ${AUDIT_COLS.map((c) => 'drop column if exists ' + c).join(', ')}';
end
$drop$;`,
  restore: `-- pre-image (20270120110000_mcdo_import_commit.sql)
${extract('20270120110000_mcdo_import_commit.sql', 'mcdo_import_commit')}`,
  revoke: `revoke all on function ${IMPORT_COMMIT_SIG} from public, anon, authenticated;`,
  grant: `grant execute on function ${IMPORT_COMMIT_SIG} to service_role;`,
  post: `do $rb$
declare
  v_fn oid := to_regprocedure('${COMMIT9_REG}');
begin
  if v_fn is null or (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mcdo_import_commit') <> 1
     or exists (select 1 from pg_proc where oid = v_fn and prosecdef)
     or not exists (select 1 from pg_proc p, unnest(p.proconfig) c where p.oid = v_fn and c = 'search_path=public, pg_temp')
     or not exists (select 1 from pg_proc p, unnest(p.proconfig) c where p.oid = v_fn and c = 'lock_timeout=5s')
     or has_function_privilege('anon', v_fn, 'execute') or has_function_privilege('authenticated', v_fn, 'execute')
     or exists (select 1 from pg_proc q, aclexplode(coalesce(q.proacl, acldefault('f', q.proowner))) a where q.oid = v_fn and a.grantee = 0)
     or not has_function_privilege('service_role', v_fn, 'execute')
     or to_regprocedure('public.mcdo_store_imports_notices_on_revert()') is not null
     or exists (select 1 from pg_trigger t where t.tgrelid = 'public.mcdo_store_imports'::regclass and t.tgname = 'mcdo_store_imports_notices_on_revert_trg')
     or exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'mcdo_store_imports' and column_name in (${AUDIT_COLS.map((c) => "'" + c + "'").join(', ')})) then
    raise exception 'mcdo import commit audit rollback postconditions failed' using errcode = 'P0001';
  end if;
end
$rb$;`,
}
const auditRollbackText = `-- ROLLBACK for ${AUDIT_MIG} (issues #3152, #3012, #2967). GENERATED by scripts/mcdo-form/gen-mcdo-pause-hold-undone-rollback.mjs: fix the generator,
-- never this file. Hand-run by the owner on prod (never \`supabase db push\`), run as ONE transaction that stops at the first error: \`psql --single-transaction -v ON_ERROR_STOP=1 -f <this file>\` (never a plain \`psql -f\`: it is autocommit and goes on after an error). Dry run first: \`{ echo "begin;"; cat <this file>; echo "rollback;"; } | psql -v ON_ERROR_STOP=1\`. Rehearsed by supabase/tests/mcdo_import_commit_audit_rollback.test.sql.
-- Effect: the 12-argument mcdo_import_commit is dropped and the 9-argument one of 20270120110000 is back (grants restated); the Undo trigger mcdo_store_imports_notices_on_revert_trg and its function are
-- dropped; mcdo_store_imports.${AUDIT_COLS.join(', ')} are dropped. The old app's Confirm (the #3095 build) writes its history row and sends its notices itself again.
-- ORDER:
--   (1) with the NEW app still live, wait until nothing is owed:  select count(*) from public.mcdo_store_imports where notices is not null and notices_sent_at is null  =  0
--       (the mcdo-form-send sweep retries every minute; a failing item keeps the count above 0 until its cause is fixed, and Cron health shows the step error);
--   (2) roll the APP back to the #3095 build (its Confirm then gets PGRST202 and is refused, so nothing new becomes owed);
--   (3) run this file. It takes an ACCESS EXCLUSIVE lock on mcdo_store_imports FIRST (an in-flight Confirm, Undo or delivery waits or is refused under the 5 s lock_timeout; a SHARE ROW EXCLUSIVE
--       lock would not stop a SELECT FOR UPDATE and the column drops could deadlock), then refuses with P0001 while any row is owed. If it refuses, redeploy the new app, let the sweep drain, and repeat.
-- Run it BEFORE docs/runbooks/2027-01-20-mcdo-import-fence-rollback.sql (which refuses while the 12-argument function exists); the 2027-01-20 import-commit rollback then finds the 9-argument function it needs.
-- ROLL-FORWARD: apply ${AUDIT_MIG} again, then redeploy the new app.

${auditSteps.guard}

${auditSteps.drop}

${auditSteps.restore}
${auditSteps.revoke}
${auditSteps.grant}

${auditSteps.post}
`

// The rehearsal: generated from the SAME strings, one rolled-back transaction (precedent: supabase/tests/sub_detachments_stats_rollback.test.sql).
function auditRollbackTap() {
  const t = (sql) => `$tap$${sql}$tap$`
  const a = []
  a.push(`select throws_ok(${t(auditSteps.guard)}, 'P0001', null, 'a partly delivered import (1 of 3 items): the rollback guard refuses while a notice is owed');`)
  a.push(`select throws_ok(${t(auditSteps.drop)}, 'P0001', null, 'a partly delivered import: the drop block alone refuses while a notice is owed (a run outside one transaction cannot drop the columns)');`)
  a.push(`select ok((select count(*) = 6 from information_schema.columns where table_schema = 'public' and table_name = 'mcdo_store_imports' and column_name in (${AUDIT_COLS.map((c) => "'" + c + "'").join(', ')})) and to_regprocedure('${COMMIT12_REG}') is not null, 'the refused drop block dropped nothing: the six columns and the 12-argument function are still there');`)
  a.push(`select ok((select notices_done = '{0}' and notices_sent_at is null and notices is not null from public.mcdo_store_imports where id = 'a1a1a1a1-0000-4000-8000-0000000009f1'), 'the refusal changed nothing: the row is as it was');`)
  a.push(`select throws_ok(${t(FENCE_GUARD)}, 'P0001', ${"'" + FENCE_ORDER_MSG + "'"}, 'out of order: the fence rollback refuses while the 12-argument function exists');`)
  const afterDrain = []
  afterDrain.push(`select lives_ok(${t(auditSteps.guard)}, 'drained: the rollback guard passes');`)
  for (const k of ['drop', 'restore', 'revoke', 'grant', 'post']) afterDrain.push(`select lives_ok(${t(auditSteps[k])}, 'drained: the rollback step ${k} runs');`)
  afterDrain.push(`select ok(to_regprocedure('${COMMIT9_REG}') is not null and has_function_privilege('service_role', '${COMMIT9_REG}'::regprocedure, 'execute') and not has_function_privilege('anon', '${COMMIT9_REG}'::regprocedure, 'execute') and not has_function_privilege('authenticated', '${COMMIT9_REG}'::regprocedure, 'execute') and (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mcdo_import_commit') = 1, 'the 9-argument function is back with service_role-only EXECUTE and is the only overload');`)
  afterDrain.push(`select ok(to_regprocedure('${COMMIT12_REG}') is null and to_regprocedure('public.mcdo_store_imports_notices_on_revert()') is null and not exists (select 1 from pg_trigger where tgname = 'mcdo_store_imports_notices_on_revert_trg') and not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'mcdo_store_imports' and column_name in (${AUDIT_COLS.map((c) => "'" + c + "'").join(', ')})), 'the 12-argument function, the Undo trigger and its function and the six columns are gone');`)
  afterDrain.push(`select lives_ok(${t(FENCE_GUARD)}, 'in order: the fence rollback guard now passes');`)
  const n = a.length + afterDrain.length
  return `-- GENERATED by scripts/mcdo-form/gen-mcdo-pause-hold-undone-rollback.mjs from docs/runbooks/2027-01-22-mcdo-import-commit-audit-rollback.sql and the fence rollback guard: do not edit.
-- Regenerate: node scripts/mcdo-form/gen-mcdo-pause-hold-undone-rollback.mjs
-- Rehearsal of the rollback of ${AUDIT_MIG} in ONE rolled-back transaction, as the privileged connection: (a) a partly delivered import makes the guard AND the drop block alone raise P0001 and leaves the row, the columns and the function unchanged,
-- (b) out of order, the fence rollback guard raises while the 12-argument function exists, (c) once drained the rollback runs: the 9-argument function is back with service_role-only EXECUTE,
-- the 12-argument function, the trigger and the columns are gone. Synthetic fixtures only.
begin;
create extension if not exists pgtap with schema extensions;
select plan(${n});

insert into public.mcdo_store_imports (id, source_quarter, status, parsed_payload, committed_at, notices, notices_done)
  values ('a1a1a1a1-0000-4000-8000-0000000009f1', '2026Q4', 'committed', '[]'::jsonb, now() - interval '1 day',
          '{"v":1,"quarter":"2026Q4","contact":[{"detachmentId":"d1d1d1d1-0000-4000-8000-0000000009f1","stores":[{"storeCode":"RB1","storeName":"pgTAP Rollback Store","fields":["rgm_name"]}]},{"detachmentId":"d1d1d1d1-0000-4000-8000-0000000009f2","stores":[{"storeCode":"RB2","storeName":"pgTAP Rollback Store 2","fields":["rgm_name"]}]}],"closed":[],"droppedColumns":[],"layoutSuspect":[{"sheet":"Sheet 1","storeCount":1}]}'::jsonb,
          '{0}');

${a.join('\n')}

-- drained: every item delivered
update public.mcdo_store_imports set notices_done = '{0,1,2}', notices_sent_at = now() where id = 'a1a1a1a1-0000-4000-8000-0000000009f1';

${afterDrain.join('\n')}

select * from finish();
rollback;
`
}

const outputs = [
  [join(ROOT, 'docs', 'runbooks', '2027-01-08-mcdo-keep-unchanged-pick-held-rollback.sql'), pickText],
  [join(ROOT, 'docs', 'runbooks', '2027-01-08-mcdo-duplicate-rejections-rollback.sql'), clearText],
  [join(ROOT, 'docs', 'runbooks', '2027-01-12-mcdo-store-edit-keeps-unchanged-rollback.sql'), keepsText],
  [join(ROOT, 'docs', 'runbooks', '2027-01-13-mcdo-loose-bulk-undo-rollback.sql'), undoText],
  [join(ROOT, 'docs', 'runbooks', '2027-01-16-mcdo-roving-lock-order-rollback.sql'), lockOrderText],
  [join(ROOT, 'docs', 'runbooks', '2027-01-18-mcdo-save-expected-rollback.sql'), saveExpectedText],
  [join(ROOT, 'docs', 'runbooks', '2027-01-20-mcdo-import-commit-rollback.sql'), importCommitText],
  [join(ROOT, 'docs', 'runbooks', '2027-01-20-mcdo-import-fence-rollback.sql'), fenceRollbackText],
  [join(ROOT, 'docs', 'runbooks', '2027-01-22-mcdo-import-commit-audit-rollback.sql'), auditRollbackText],
  [join(ROOT, 'supabase', 'tests', 'mcdo_import_commit_audit_rollback.test.sql'), auditRollbackTap()],
]
if (process.argv.includes('--check')) {
  let stale = false
  for (const [file, want] of outputs) {
    let cur = ''
    try { cur = readFileSync(file, 'utf8') } catch { /* missing */ }
    if (cur !== want) { console.error(`rollback runbook is stale: ${file}; run node scripts/mcdo-form/gen-mcdo-pause-hold-undone-rollback.mjs`); stale = true }
  }
  if (stale) process.exit(1)
  console.log('rollback runbooks are up to date')
} else {
  for (const [file, want] of outputs) {
    writeFileSync(file, want)
    console.log(`wrote ${file} (${want.split('\n').length} lines)`)
  }
}
