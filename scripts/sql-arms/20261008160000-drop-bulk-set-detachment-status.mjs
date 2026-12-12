// scripts/sql-arms/20261008160000-drop-bulk-set-detachment-status.mjs
// Arms for 20261008160000_drop_bulk_set_detachment_status.sql: the pre-termination-guard bulk status RPC is gone,
// the table it wrote is untouched, and the drop is idempotent.
//
// The fixture is the REAL old function: its CREATE + GRANTs are sliced verbatim out of
// 20260601120001_bulk_set_detachment_status.sql, then the search_path ALTER from 20260601140000 and the anon REVOKE
// from 20260916123000 are applied as those migrations did. Only public.detachments (id, status) is a stub.
//
// Proves: (1) after the payload the function is gone (no overload of that name in any schema); public.detachments and its rows are
// untouched; (2) applying the payload twice is fine. CONTROLS that must FAIL: the fixture really carries the old
// function (no payload -> the same check raises); BITE: an inject that re-creates the function after the payload
// trips the check ('old bulk RPC still present'); the payload with its DROP removed trips its own postcondition.
// Not covered: that the replacement RPCs (set_detachment_status / undo_detachment_status_batch) are untouched -- the
// fixture does not include them; 20261007140000-detachment-termination-guard.mjs owns those.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'

const MIG = 'supabase/migrations/20261008160000_drop_bulk_set_detachment_status.sql'
const ORIG = 'supabase/migrations/20260601120001_bulk_set_detachment_status.sql'

const slice = (file, from, to) => {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.includes(from))
  const b = lines.findIndex((l, i) => i >= a && l.includes(to))
  if (a === -1 || b === -1) throw new Error(`anchors not found in ${file}: ${from} .. ${to}`)
  return lines.slice(a, b + 1).join('\n')
}
const payload = slice(MIG, 'BEGIN;', 'COMMIT;')
// The old function, verbatim (CREATE through both GRANTs). Never patched with String.replace: it holds $$.
const OLD_RPC = slice(ORIG, 'create or replace function public.bulk_set_detachment_status(', 'to service_role;')
if (!OLD_RPC.includes('grant execute on function public.bulk_set_detachment_status(uuid[], text) to authenticated;')) {
  throw new Error('fixture: the original GRANT is not in the sliced SQL')
}

// The control that removes the DROP: split/join, and it throws if the target text moved.
const DROP = 'DROP FUNCTION IF EXISTS public.bulk_set_detachment_status(uuid[], text);'
const parts = payload.split(DROP)
if (parts.length !== 2) throw new Error('control: the DROP statement is not in the migration payload exactly once')
const noDrop = parts.join('-- DROP removed for the control arm')

const SIG = `'public.bulk_set_detachment_status(uuid[], text)'`
const gone = `to_regprocedure(${SIG}) IS NULL`
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const stillThere = assert(gone, 'old bulk RPC still present')

const fixture = `
CREATE TABLE public.detachments (id uuid PRIMARY KEY, status text NOT NULL);
INSERT INTO public.detachments VALUES ('00000000-0000-0000-0000-000000000001', 'operational'),
                                      ('00000000-0000-0000-0000-000000000002', 'terminated');
GRANT SELECT, UPDATE ON public.detachments TO authenticated;
${OLD_RPC}
-- 20260601140000_advisor_function_hardening.sql
alter function public.bulk_set_detachment_status(p_ids uuid[], p_status text) set search_path = public, extensions, pg_temp;
-- 20260916123000_revoke_application_anon_execute.sql
REVOKE EXECUTE ON FUNCTION public.bulk_set_detachment_status(uuid[], text) FROM PUBLIC, anon;
`

export default {
  fixture,
  payload,
  arms: [
    { name: 'the old bulk RPC is gone after the migration, with no function of that name left in any schema',
      check: `${stillThere}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'bulk_set_detachment_status')`, 'a bulk_set_detachment_status overload survived')}`,
      expect: 'pass' },
    { name: 'public.detachments and its rows are untouched by the drop',
      check: assert(`(SELECT count(*) FROM public.detachments) = 2
          AND (SELECT status FROM public.detachments WHERE id = '00000000-0000-0000-0000-000000000002') = 'terminated'`, 'detachments rows changed'),
      expect: 'pass' },
    { name: 'idempotent: applying the payload a second time is fine and the function stays gone',
      inject: payload,
      check: stillThere,
      expect: 'pass' },
    { name: 'CONTROL fixture: without the migration the old function is present (the check has teeth)',
      payload: 'SELECT 1;',
      check: stillThere,
      expectError: 'old bulk RPC still present' },
    { name: 'BITE: re-creating the function after the payload trips the check',
      inject: OLD_RPC,
      check: stillThere,
      expectError: 'old bulk RPC still present' },
    { name: "CONTROL: the payload with its DROP removed trips the migration's own postcondition",
      payload: noDrop,
      expectError: 'bulk_set_detachment_status still exists' },
  ],
}
