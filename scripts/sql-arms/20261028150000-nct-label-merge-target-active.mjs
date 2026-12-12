// scripts/sql-arms/20261028150000-nct-label-merge-target-active.mjs
// Arms for 20261028150000_nct_label_merge_target_active.sql: nct_label_merge re-reads the target's `active` flag after
// its row locks and refuses a target that was turned off since the caller looked (the action's own check is an earlier read).
//
// The world is the option-lists spec's own: its fixture plus the whole 20261006160000 migration, so the function being
// replaced is the real pre-fix one. Only the new CREATE OR REPLACE is the payload.
//
// Proves: (a) a turned-off target -> raises merge_target_inactive (P0001), tags stay on the source, the source row is kept,
// no option_list_changes row is written; (b) an active target merges as before (moved count, source deleted, journal row);
// (c) a turned-off SOURCE still merges into an active target (only the target is checked); (d) the pre-fix function (no payload)
// DOES merge into the turned-off target, so the fixture is faithful to the bug; (e) a system label as the source is still
// refused with nct_label_locked ahead of the new check. CONTROL that must FAIL: the payload with the new IF removed lets
// the merge through, failing arm (a)'s check.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'
import { assert, id, slice } from './lib/kit.mjs'
import optionLists from './20261006160000-option-lists.mjs'

const MIG = 'supabase/migrations/20261028150000_nct_label_merge_target_active.sql'

const migration = fs.readFileSync(MIG, 'utf8')
// The migration's timeouts are SET LOCAL (a no-op outside a transaction); the arms run the function itself.
for (const needle of ["SET LOCAL lock_timeout = '3s';", "SET LOCAL statement_timeout = '60s';"]) {
  if (!migration.includes(needle)) throw new Error(`migration is missing: ${needle}`)
}
const payload = slice(MIG, 'CREATE OR REPLACE FUNCTION public.nct_label_merge(', 'END $$;')

// Control: a text mutation that throws when its target is absent, so it can never silently become a no-op.
const mutate = (sql, from, to, what) => {
  if (!sql.includes(from)) throw new Error(`control: ${what} not found in the migration payload`)
  return sql.replace(from, () => to)
}
const withoutCheck = mutate(payload, "  IF NOT v_to_active THEN RAISE EXCEPTION 'merge_target_inactive'; END IF;\n", '', 'the merge_target_inactive check')

const SOURCE = 51, TARGET = 52, SYSTEM = 53   // option-lists fixture: Late (2 tags), Tardy, a keyed system label
const TURN_OFF = (n) => `UPDATE public.non_conforming_tag_labels SET active = false WHERE id = '${id(n)}';`
// Count the journal before anything runs, so "wrote no row" does not depend on what the fixture seeded.
const REMEMBER = `CREATE TABLE public.chg0 AS SELECT count(*) AS c FROM public.option_list_changes;`
const MERGE = `public.nct_label_merge('${id(SOURCE)}', '${id(TARGET)}', NULL)`

// The merge must raise exactly merge_target_inactive; a merge that goes through raises 'merge NOT refused' instead.
const refusedThenUntouched = `
DO $t$ BEGIN PERFORM ${MERGE}; RAISE EXCEPTION 'merge NOT refused';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM <> 'merge_target_inactive' THEN RAISE; END IF;
END $t$;
${assert(`(SELECT count(*) FROM public.non_conforming_tags WHERE label_id = '${id(SOURCE)}') = 2`, 'tags left the source')}
${assert(`(SELECT count(*) FROM public.non_conforming_tags WHERE label_id = '${id(TARGET)}') = 0`, 'tags landed on the target')}
${assert(`EXISTS (SELECT 1 FROM public.non_conforming_tag_labels WHERE id = '${id(SOURCE)}')`, 'source row was deleted')}
${assert(`(SELECT count(*) FROM public.option_list_changes) = (SELECT c FROM public.chg0)`, 'a journal row was written')}`

export default {
  fixture: `${optionLists.fixture}\n${optionLists.payload}\n${REMEMBER}`,
  payload,
  arms: [
    { name: '(a) a turned-off target: raises merge_target_inactive; tags stay, source kept, nothing journalled',
      setup: TURN_OFF(TARGET),
      check: refusedThenUntouched,
      expect: 'pass' },
    { name: '(a2) the refusal is a plain P0001 (not the same-row 22023 no-op, not P0002)',
      setup: TURN_OFF(TARGET),
      check: `DO $t$ BEGIN PERFORM ${MERGE}; RAISE EXCEPTION 'merge NOT refused';
        EXCEPTION WHEN SQLSTATE 'P0001' THEN IF SQLERRM <> 'merge_target_inactive' THEN RAISE; END IF; END $t$;`,
      expect: 'pass' },
    { name: '(b) an active target merges as before: moved count, source deleted, journal row',
      check:
        assert(`(${MERGE}->>'moved')::int = 2`, 'wrong moved count') +
        assert(`(SELECT count(*) FROM public.non_conforming_tags WHERE label_id = '${id(TARGET)}') = 2`, 'tags not moved') +
        assert(`NOT EXISTS (SELECT 1 FROM public.non_conforming_tag_labels WHERE id = '${id(SOURCE)}')`, 'source label not deleted') +
        assert(`(SELECT count(*) FROM public.option_list_changes) = (SELECT c FROM public.chg0) + 1`, 'exactly one journal row expected') +
        assert(`(SELECT list_key || ':' || action FROM public.option_list_changes ORDER BY id DESC LIMIT 1) = 'nct_label:merge'`, 'nct merge not journalled'),
      expect: 'pass' },
    { name: '(c) a turned-off SOURCE still merges into an active target',
      setup: TURN_OFF(SOURCE),
      check: assert(`(${MERGE}->>'moved')::int = 2`, 'merge of a turned-off source refused') +
        assert(`NOT EXISTS (SELECT 1 FROM public.non_conforming_tag_labels WHERE id = '${id(SOURCE)}')`, 'source label not deleted'),
      expect: 'pass' },
    { name: '(e) a system label as the source is still refused with nct_label_locked, ahead of the new check',
      setup: TURN_OFF(TARGET),
      check: `SELECT public.nct_label_merge('${id(SYSTEM)}', '${id(TARGET)}', NULL);`,
      expectError: 'nct_label_locked' },
    { name: '(d) fixture is faithful: the PRE-fix function merges into the turned-off target (the bug)',
      payload: 'SELECT 1;',
      setup: TURN_OFF(TARGET),
      check: refusedThenUntouched,
      expectError: 'merge NOT refused' },
    { name: 'CONTROL: without the new IF the merge goes through, failing the inactive arm',
      payload: withoutCheck,
      setup: TURN_OFF(TARGET),
      check: refusedThenUntouched,
      expectError: 'merge NOT refused' },
  ],
}
