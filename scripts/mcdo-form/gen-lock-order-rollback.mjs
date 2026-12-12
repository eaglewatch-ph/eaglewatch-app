#!/usr/bin/env node
// replay-ok: Generator of a hand-run rollback runbook (never a migration), reads migration files only.
// scripts/mcdo-form/gen-lock-order-rollback.mjs [--check] — generates docs/runbooks/2026-12-10-mcdo-lock-order-rollback.sql from the files that
// define the PRE-migration bodies, never typed by hand (plan docs/superpowers/plans/2026-11-15-mcdo-lock-order.md section 7 "Rollback"):
//   PA (20261202100000_mcdo_send_hardening.sql)   invalidate_mcdo_sends, mcdo_send_finish_attempt   (so #2075 / #2090 survive the rollback)
//   U  (20261119100000_uir_mcdo_sends.sql)        every other replaced mcdo function
//   AG (20261119100300_ai_grammar_apply_system.sql) ai_grammar_apply_system
//   20261008150200_guard_uirs_client_id_resync.sql  the two client_id resync trigger functions
// The saver is the one exception to "U verbatim": migration 20261216110000_mcdo_type_case_closed.sql replaced the 7-argument saver with an
// 8-argument one (p_case_closed boolean default null), so the rollback must restore the OLD LOCK ORDER on the 8-argument signature (a 7-argument
// create-or-replace would add a second overload next to it, which PostgREST cannot resolve, and drop the tick). The U body is transformed with
// `withCaseClosed` below; each replacement is asserted, so a changed source fails the generator instead of emitting a wrong runbook.
// Every extracted body keeps its own SET clause (h33); the REVOKE/GRANT of every replaced function is restated (h28). --check exits 1 when the committed
// runbook differs from what the sources generate.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const MIG = (f) => readFileSync(join(ROOT, 'supabase', 'migrations', f), 'utf8').split('\n')
const OUT = join(ROOT, 'docs', 'runbooks', '2026-12-10-mcdo-lock-order-rollback.sql')

const SRC = {
  PA: { file: '20261202100000_mcdo_send_hardening.sql', end: '$fn$;' },
  U: { file: '20261119100000_uir_mcdo_sends.sql', end: '$fn$;' },
  AG: { file: '20261119100300_ai_grammar_apply_system.sql', end: '$fn$;' },
  RS: { file: '20261008150200_guard_uirs_client_id_resync.sql', end: '$$;' },
}
// [source, function name, identity argument types, optional body transform]
const FUNCS = [
  ['U', 'mcdo_apply_state_rules', 'uuid, text, boolean, boolean, boolean, uuid'],
  ['U', 'guard_uirs_mcdo_send_sync', ''],
  ['U', 'mcdo_send_begin_attempt', 'uuid, uuid, uuid, integer, jsonb, text, text, integer, text'],
  ['PA', 'mcdo_send_finish_attempt', 'uuid, text, integer, text, timestamptz'],
  ['U', 'mcdo_send_recover', 'integer'],
  ['U', 'mcdo_apply_chain_decisions', 'text, bigint, jsonb'],
  ['U', 'mcdo_transition', 'uuid, text[], integer, text, jsonb, uuid, text, text'],
  ['U', 'mcdo_send_claim', 'text, uuid, uuid'],
  ['PA', 'invalidate_mcdo_sends', 'uuid[], uuid, text, text'],
  ['U', 'mcdo_save_type_mapping', 'bigint, text, text, text, boolean, boolean, uuid, boolean', withCaseClosed],
  ['U', 'mcdo_reconcile', ''],
  ['U', 'mcdo_resolve_uncertain_sent', 'uuid, integer, text, uuid, text'],
  ['U', 'mcdo_import_apply_match', 'uuid, text, integer, text, uuid, uuid, text'],
  ['AG', 'ai_grammar_apply_system', 'uuid, uuid, uuid, bigint, jsonb, text'],
  ['RS', 'stores_resync_uir_client_id', ''],
  ['RS', 'detachments_resync_uir_client_id', ''],
]

/** U's 7-argument saver body -> the same old-lock-order body on the 8-argument signature of 20261216110000 (p_case_closed: null keeps the row's
 *  value on update, false on insert), so the tick and its behaviour survive the rollback. */
function withCaseClosed(body) {
  const swap = (text, from, to) => {
    if (text.split(from).length !== 2) throw new Error(`withCaseClosed: expected exactly one "${from}" in the U saver body`)
    return text.replace(from, to)
  }
  let out = body
  out = swap(out, 'p_ongoing boolean, p_active boolean, p_actor uuid\n)', 'p_ongoing boolean, p_active boolean, p_actor uuid,\n  p_case_closed boolean default null\n)')
  out = swap(out, '(our_colour, our_type, mcdo_type, ongoing, active, updated_by, updated_at)', '(our_colour, our_type, mcdo_type, ongoing, send_case_closed, active, updated_by, updated_at)')
  out = swap(out, 'values (p_colour, p_type, p_mcdo_type, p_ongoing, p_active, p_actor, now());', 'values (p_colour, p_type, p_mcdo_type, p_ongoing, coalesce(p_case_closed, false), p_active, p_actor, now());')
  out = swap(out, 'set mcdo_type = p_mcdo_type, ongoing = p_ongoing, active = p_active, updated_by = p_actor, updated_at = now()', 'set mcdo_type = p_mcdo_type, ongoing = p_ongoing, send_case_closed = coalesce(p_case_closed, send_case_closed), active = p_active,\n           updated_by = p_actor, updated_at = now()')
  return out
}

function extract(src, name) {
  const lines = MIG(SRC[src].file)
  const re = new RegExp(`^create (or replace )?function public\\.${name}\\s*\\(`, 'i')
  const at = lines.findIndex((l) => re.test(l))
  if (at < 0) throw new Error(`${name}: not found in ${SRC[src].file}`)
  let to = at
  while (to < lines.length && lines[to].trim() !== SRC[src].end) to++
  if (to >= lines.length) throw new Error(`${name}: no end marker ${SRC[src].end} in ${SRC[src].file}`)
  const body = lines.slice(at, to + 1)
  body[0] = body[0].replace(/^create (or replace )?function/i, 'create or replace function')
  return body.join('\n')
}

const parts = []
parts.push(`-- McDo lock order (PR B) ROLLBACK: restores the pre-migration function bodies. GENERATED by scripts/mcdo-form/gen-lock-order-rollback.mjs from
--   PA 20261202100000_mcdo_send_hardening.sql        invalidate_mcdo_sends, mcdo_send_finish_attempt (so #2075 and #2090 survive this rollback)
--   U  20261119100000_uir_mcdo_sends.sql             every other replaced mcdo function
--   AG 20261119100300_ai_grammar_apply_system.sql    ai_grammar_apply_system
--   RS 20261008150200_guard_uirs_client_id_resync.sql the two client_id resync trigger functions
-- RUN AFTER 20261216110000_mcdo_type_case_closed.sql: the saver is restored on its 8-argument signature (p_case_closed, send_case_closed kept) with the
-- old lock order; the file refuses to run when that 8-argument saver is not there.
-- CANNOT RUN AFTER 20261222100100_mcdo_drop_settings_mapping_version.sql (#2248): that migration drops mcdo_form_settings.mapping_version (and its freeze trigger
-- and function), and this rollback re-syncs that column and restores bodies that read it, so it can no longer put the old behaviour back. The file refuses to
-- run (nothing applied) when the column is gone. Rolling back past that drop means re-adding the column first (add it, then set it from mcdo_mapping_state): a
-- separate, deliberate step, not something this file does. The 20261222100000 fence (#2231) is not restored by this rollback either: its pre-image bodies are
-- the 20261119100000 ones, which have no fence.
-- Do not edit by hand: change the generator and regenerate (\`--check\` fails CI-by-hand when this file is stale). Every SET clause is carried by the
-- extracted bodies (h33), every REVOKE/GRANT is restated (h28).
--
-- PROCEDURE (owner go only; dry run first inside \`begin; <this file>; rollback;\`; ONE Query, the production call shape of
-- docs/superpowers/plans/2026-11-15-mcdo-lock-order.md section 6.4; never \`psql -f\`):
--   (1) this file: bounded waits, the saver's advisory lock (waits for in-flight new-body savers; later callers queue) and a held-lock assertion;
--   (2) SHARE ROW EXCLUSIVE on guard_uirs until commit, taken FIRST after the advisory lock (as the forward migration's trigger DDL does: no
--       guard_uirs statement can straddle the swap of the row and statement trigger function bodies, so none is synced by neither). This is the only
--       statement that may WAIT for a lock, under the 3 s lock_timeout; at that point this transaction holds only the advisory lock, which every
--       lock-order-conforming caller takes before any guard_uirs row, so nobody holding a guard_uirs write lock waits on it. Every lock taken after it
--       is NOWAIT, so this transaction never waits while it holds the table lock: ai_grammar_apply_system holds the settings row FOR SHARE and then
--       needs ROW EXCLUSIVE on guard_uirs, and mcdo_send_begin_attempt / mcdo_send_finish_attempt / a user UPDATE hold guard_uirs row locks and then
--       need the settings row, so ANY blocking wait for the settings row (before or after the table lock) can close a deadlock cycle;
--   (3) the MV freeze: a new-body saver queued behind this transaction resumes after commit and fails at its last statement (its MV bump), rolling
--       back its whole save, so it can never leave mcdo_mapping_state ahead of settings (its table lock is NOWAIT, see above);
--   (4) the settings gate is neutralised with CREATE OR REPLACE (the trigger stays, inert: no ACCESS EXCLUSIVE on mcdo_form_settings and no
--       top-level DROP, which the apply route can refuse); then the settings row is locked FOR UPDATE NOWAIT immediately before
--       settings.mapping_version is re-synced from mcdo_mapping_state.
--   IF IT FAILS with 55P03 (lock_not_available: lock_timeout on the table lock, or NOWAIT on mapping_state / the settings row) the transaction
--   rolls back and nothing is applied: just re-run the whole file (the contended locks are held for milliseconds by in-flight sends and saves).
--   (5) the pre-image bodies below, the row trigger function guard_uirs_mcdo_send_sync() live again (its trigger trg_mcdo_send_sync was never
--       dropped), the two statement-level trigger functions neutralised the same way, the two resync functions restored;
--   (6) assertions (settings = MV, lock still held), commit.
-- THEN: (7) deploy the PREVIOUS app build at once (it reads settings.mapping_version; a save in the gap runs the old saver and bumps only settings);
--   (8) the new table, column, index, helper functions, the MV freeze and the inert gates stay (harmless; a later roll-forward re-arms them with
--       CREATE OR REPLACE FUNCTION, neutralises the MV freeze the same way and re-syncs MV from settings under the same lock);
--   (9) verify pg_get_functiondef of every replaced function equals the pre-migration dump (scripts/mcdo-form/dump-mcdo-functions.mjs) and that PR A's
--       postconditions still hold. Never drop mcdo_trigger_errors.

set local lock_timeout = '3s';

select pg_advisory_xact_lock(hashtextextended('mcdo_save_type_mapping', 0));

do $rb$
begin
  if not exists (
    select 1 from pg_locks l
     where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted
       and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('mcdo_save_type_mapping', 0)
  ) then
    raise exception 'mcdo lock order rollback: the saver advisory lock is not held, so the runner did not run this file as one transaction; nothing was applied'
      using errcode = 'P0001';
  end if;
end
$rb$;

-- precondition: the loose-duplicates rollback ran first (20261224100000 replaced mcdo_import_apply_match with an 8-argument function; the 7-argument
-- create-or-replace below would leave a second overload next to it and make every named-argument call ambiguous)
do $rb$
begin
  if to_regprocedure('public.mcdo_import_apply_match(uuid,text,integer,text,uuid,uuid,text,text)') is not null then
    raise exception 'mcdo lock order rollback: the 8-argument mcdo_import_apply_match (migration 20261224100000) is live; run docs/runbooks/2026-12-24-mcdo-loose-duplicates-rollback.sql first; nothing was applied'
      using errcode = 'P0001';
  end if;
end
$rb$;

-- precondition: the 8-argument saver of 20261216110000 is the one being replaced (a 7-argument create-or-replace would leave two overloads)
do $rb$
begin
  if to_regprocedure('public.mcdo_save_type_mapping(bigint,text,text,text,boolean,boolean,uuid,boolean)') is null then
    raise exception 'mcdo lock order rollback: the 8-argument mcdo_save_type_mapping (migration 20261216110000) is not live; nothing was applied'
      using errcode = 'P0001';
  end if;
end
$rb$;

-- precondition: the frozen settings column must still exist (#2248 dropped it in 20261222100100): the pre-image bodies below read it and the re-sync writes it
do $rb$
begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'mcdo_form_settings' and column_name = 'mapping_version') then
    raise exception 'mcdo lock order rollback: mcdo_form_settings.mapping_version was dropped by migration 20261222100100 (#2248), so this rollback can no longer run; nothing was applied'
      using errcode = 'P0001';
  end if;
end
$rb$;

-- (2) the table lock FIRST: the only waiting lock statement (3 s lock_timeout; the advisory lock is the only lock held so far). Held until commit
-- (inside a DO block: the apply route may refuse a top-level LOCK)
do $rb$
begin
  lock table public.guard_uirs in share row exclusive mode;
end
$rb$;

-- (3) the MV freeze. Its DDL needs ACCESS EXCLUSIVE on mcdo_mapping_state: NOWAIT, so this transaction never waits while it holds the table lock
do $rb$
begin
  lock table public.mcdo_mapping_state in access exclusive mode nowait;
end
$rb$;
create or replace function public.mcdo_mapping_state_frozen() returns trigger
language plpgsql set search_path = public, pg_temp as $fn$
begin
  raise exception 'mcdo_mapping_state is frozen by the lock-order rollback: read/write mcdo_form_settings.mapping_version' using errcode = 'P0001';
end
$fn$;
revoke all on function public.mcdo_mapping_state_frozen() from public, anon, authenticated;
drop trigger if exists mcdo_mapping_state_frozen on public.mcdo_mapping_state;
create trigger mcdo_mapping_state_frozen before update on public.mcdo_mapping_state
  for each row execute function public.mcdo_mapping_state_frozen();

-- (4) neutralise the settings gate, then lock the settings row NOWAIT and re-sync the column
create or replace function public.mcdo_settings_mapping_version_frozen() returns trigger
language plpgsql set search_path = public, pg_temp as $fn$
begin return new; end
$fn$;
revoke all on function public.mcdo_settings_mapping_version_frozen() from public, anon, authenticated;
-- NOWAIT, immediately before the UPDATE: ai_grammar_apply_system holds this row FOR SHARE while it waits for ROW EXCLUSIVE on guard_uirs (held
-- against it above), so a blocking wait here would deadlock; fail at once with 55P03 and re-run instead
do $rb$
begin
  perform 1 from public.mcdo_form_settings for update nowait;
end
$rb$;
update public.mcdo_form_settings set mapping_version = (select m.mapping_version from public.mcdo_mapping_state m);
`)

parts.push('-- (5) the pre-image bodies')
for (const [src, name, , transform] of FUNCS) {
  const body = extract(src, name)
  parts.push(`-- ${name}  (from ${src}: ${SRC[src].file}${transform ? '; ' + transform.name + ': 8-argument signature of 20261216110000' : ''})\n${transform ? transform(body) : body}\n`)
}

parts.push(`-- the two statement-level sync trigger functions become inert; their triggers stay (no DROP TRIGGER)
create or replace function public.guard_uirs_mcdo_send_sync_ins() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
begin return null; end
$fn$;
create or replace function public.guard_uirs_mcdo_send_sync_upd() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
begin return null; end
$fn$;
`)

const rg = []
for (const [, name, args] of FUNCS) rg.push(`revoke all on function public.${name}(${args}) from public, anon, authenticated;`)
for (const n of ['guard_uirs_mcdo_send_sync_ins', 'guard_uirs_mcdo_send_sync_upd']) rg.push(`revoke all on function public.${n}() from public, anon, authenticated;`)
for (const [, name, args] of FUNCS) rg.push(`grant execute on function public.${name}(${args}) to service_role;`)
for (const n of ['guard_uirs_mcdo_send_sync_ins', 'guard_uirs_mcdo_send_sync_upd']) rg.push(`grant execute on function public.${n}() to service_role;`)
parts.push(`-- grants restated (h28)\n${rg.join('\n')}\n`)

parts.push(`-- (6) assertions; then the transaction ends with the runner's commit
do $rb$
begin
  if (select s.mapping_version from public.mcdo_form_settings s) is distinct from (select m.mapping_version from public.mcdo_mapping_state m) then
    raise exception 'mcdo lock order rollback: settings.mapping_version is not equal to mcdo_mapping_state.mapping_version' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from pg_locks l
     where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted
       and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('mcdo_save_type_mapping', 0)
  ) then
    raise exception 'mcdo lock order rollback: the saver advisory lock is no longer held at the end of the file' using errcode = 'P0001';
  end if;
end
$rb$;
`)

const text = parts.join('\n')
if (process.argv.includes('--check')) {
  let cur = ''
  try { cur = readFileSync(OUT, 'utf8') } catch { /* missing */ }
  if (cur !== text) { console.error('rollback runbook is stale: run node scripts/mcdo-form/gen-lock-order-rollback.mjs'); process.exit(1) }
  console.log('rollback runbook is up to date')
} else {
  writeFileSync(OUT, text)
  console.log(`wrote ${OUT} (${text.split('\n').length} lines)`)
}
