#!/usr/bin/env node
// replay-ok: Read-only catalog dump for the McDo lock-order rollback proof, not a migration generator.
// scripts/mcdo-form/dump-mcdo-functions.mjs <out-file> — writes pg_get_functiondef + proconfig + proacl of every function the lock-order migration
// replaces (plus the guard_uirs / mcdo_form_settings trigger list) from the dedicated pipeline DB. Run before the migration and after the rollback
// script, then `diff` the two files (plan docs/superpowers/plans/2026-11-15-mcdo-lock-order.md section 7 "Rollback", task 12).
import { writeFileSync } from 'node:fs'
import { assertPipelineContainer, CONTAINER, must } from './lib/psql-sessions.mjs'

assertPipelineContainer()
const out = process.argv[2]
if (!out) { console.error('usage: dump-mcdo-functions.mjs <out-file>'); process.exit(2) }
const NAMES = [
  'mcdo_apply_state_rules', 'guard_uirs_mcdo_send_sync', 'mcdo_send_begin_attempt', 'mcdo_send_finish_attempt', 'mcdo_send_recover',
  'mcdo_apply_chain_decisions', 'mcdo_transition', 'mcdo_send_claim', 'invalidate_mcdo_sends', 'mcdo_save_type_mapping', 'mcdo_reconcile',
  'mcdo_resolve_uncertain_sent', 'mcdo_import_apply_match', 'ai_grammar_apply_system', 'stores_resync_uir_client_id', 'detachments_resync_uir_client_id',
]
const list = NAMES.map((n) => `'${n}'`).join(',')
const defs = must(`
  select '=== ' || p.oid::regprocedure::text || E'\\nproconfig: ' || coalesce(p.proconfig::text, '-') || E'\\nproacl: ' || coalesce(p.proacl::text, '-')
         || E'\\nsecdef: ' || p.prosecdef || E'\\n' || pg_get_functiondef(p.oid)
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in (${list})
   order by p.oid::regprocedure::text;`)
const trg = must(`
  select '--- trigger ' || c.relname || ': ' || pg_get_triggerdef(t.oid) || ' enabled=' || t.tgenabled::text
    from pg_trigger t join pg_class c on c.oid = t.tgrelid
   where not t.tgisinternal and c.relname in ('guard_uirs', 'mcdo_form_settings') and t.tgname ~ '(mcdo|sync)'
   order by c.relname, t.tgname;`)
writeFileSync(out, `# ${CONTAINER}\n${defs}\n${trg}`)
console.log(`wrote ${out} (${defs.split('\n=== ').length} functions)`)
