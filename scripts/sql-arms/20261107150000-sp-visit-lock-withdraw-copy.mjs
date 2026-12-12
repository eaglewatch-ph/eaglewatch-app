// scripts/sql-arms/20261107150000-sp-visit-lock-withdraw-copy.mjs
// One message in sp_inspection_visit_dates_guard() gets clearer copy (the "payroll period already submitted or approved" refusal now
// tells an SA with a pending submission to Withdraw it first). The migration edits the LIVE function body in place inside one DO block
// (anchor + exact byte delta + postconditions), so the proofs are about that edit, not about the guard's logic (the sibling spec
// 20261104120000-sp-inspection-visit-dates-lock.mjs owns that and still runs the ORIGINAL payload).
// The world is the sibling spec's fixture plus, in `setup`, its payload (so the guard function, columns and triggers exist, i.e. the
// state production is in before this migration); the payload under test is this migration (BEGIN SP VISIT LOCK COPY .. END $copy$).
// Proves: (1) fixture faithful: before the migration the locked insert is refused with the OLD text; (2) the owner SA with a SUBMITTED
// DMC filing a dated visit is refused with SQLSTATE 42501 and the NEW full text, both tables; (3) POSITIVE CONTROL: a draft DMC is not
// refused; (4) running the migration twice is a no-op (one occurrence of the new text, the body is the original plus exactly the
// delta); (5) CONTROLS that must FAIL: the anchor edited away beforehand raises; the anchor present twice raises; EXECUTE granted to
// authenticated or the function's SET changed between the CREATE OR REPLACE and the postconditions trips the postcondition (and both
// together report 2 problems, so a crash in the accumulator cannot pass as a report).
// This spec had NOT been run when it was written (the runner was unavailable to the author): its first execution is CI.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import lock, { world } from './20261104120000-sp-inspection-visit-dates-lock.mjs'
import { kit } from './20261010100100-sa-soundoff-corrections-rpcs.mjs'
import { slice, id, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261107150000_sp_visit_lock_withdraw_copy.sql'
const payload = slice(MIG, '-- BEGIN SP VISIT LOCK COPY', '$copy$;')
const FN = 'sp_inspection_visit_dates_guard'
const TBL = 'public.sa_inspections_sp'
const TBL_PS = 'public.sa_inspections_planet_sports_sp'
const DELTA = 119

const OLD_TEXT = 'This visit date is in a payroll period that is already submitted or approved. Ask an admin to record it.'
const NEW_TEXT = 'This visit date is in a payroll period that is already submitted or approved. If your submission is still waiting for review, open SA Payroll and tap Withdraw submission, then try again. Otherwise ask an admin to record it.'
if (OLD_TEXT.includes("'") || NEW_TEXT.includes("'")) throw new Error('the texts are spliced into SQL literals: no apostrophes allowed')

const { dmc } = kit
const { X, EX, DMC, PER, insVisit, visits } = world

// The defining file's function body exactly as prosrc stores it (between $fn$ and its closing line), to compute the expected length.
const defBody = (() => {
  const i = lock.payload.indexOf('AS $fn$')
  const j = lock.payload.indexOf('\n$fn$;')
  if (i < 0 || j < 0) throw new Error('the guard body markers were not found in the sibling spec payload')
  return lock.payload.slice(i + 'AS $fn$'.length, j + 1)
})()
if (!defBody.includes(OLD_TEXT)) throw new Error('the defining body does not carry the old text: the anchor in this spec is stale')

// Text mutations of THIS migration's payload (a control can never be a silent no-op: a miss throws).
const mutate = (from, to, label) => {
  if (payload.split(from).length !== 2) throw new Error(`control ${label}: expected exactly one occurrence of the splice point`)
  return payload.replace(from, () => to)
}
const AFTER_REPLACE = ", v_new);"
const GRANT_TAMPER = `EXECUTE $g$GRANT EXECUTE ON FUNCTION public.${FN}() TO authenticated$g$;`
const CONFIG_TAMPER = `EXECUTE $g$ALTER FUNCTION public.${FN}() SET search_path = public$g$;`
const grantTamper = mutate(AFTER_REPLACE, `${AFTER_REPLACE} ${GRANT_TAMPER}`, 'grantTamper')
const configTamper = mutate(AFTER_REPLACE, `${AFTER_REPLACE} ${CONFIG_TAMPER}`, 'configTamper')
const bothTamper = mutate(AFTER_REPLACE, `${AFTER_REPLACE} ${GRANT_TAMPER} ${CONFIG_TAMPER}`, 'bothTamper')

// Rewrite the LIVE body before the migration runs (setup), recreating the function with the defining file's header.
const rewriteBody = (expr) => `DO $m$ DECLARE s text; BEGIN
  SELECT prosrc INTO s FROM pg_proc WHERE proname = '${FN}';
  EXECUTE format('CREATE OR REPLACE FUNCTION public.${FN}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '''' AS %L', ${expr});
END $m$;`
const anchorGone = rewriteBody(`replace(s, 'approved. Ask an admin to record it.', 'approved. Contact an admin.')`)
const anchorTwice = rewriteBody(`s || E'\\n-- ' || '${OLD_TEXT}'`)

const SUBMITTED = `${dmc(DMC, EX.SA, PER)} UPDATE public.sa_payroll_dmcs SET submitted_at = now() WHERE id = '${id(DMC)}';`
// Insert, catch what it raised, and compare SQLSTATE and the exact message text.
const expectRefusal = (tbl, sqlstate, text) => `${asAuth(X.SA)}
  DO $x$ DECLARE s text := 'NO ERROR'; m text := ''; BEGIN
    BEGIN
      ${insVisit(tbl)}
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS s = RETURNED_SQLSTATE, m = MESSAGE_TEXT;
    END;
    IF s <> '${sqlstate}' THEN RAISE EXCEPTION 'expected SQLSTATE ${sqlstate}, got %', s; END IF;
    IF m <> '${text}' THEN RAISE EXCEPTION 'unexpected refusal text: %', m; END IF;
  END $x$;
  ${asPostgres}`

const prosrc = `(SELECT prosrc FROM pg_proc WHERE proname = '${FN}')`
const occurrences = (txt) => `((length(${prosrc}) - length(replace(${prosrc}, '${txt}', ''))) / ${txt.length})`

export default {
  fixture: lock.fixture,
  payload,
  arms: [
    {
      name: 'fixture faithful: before the migration a dated insert into a SUBMITTED period is refused with the OLD text (and the body is the defining one)',
      setup: lock.payload,
      payload: 'SELECT 1;',
      inject: SUBMITTED,
      check: `${assert(`length(${prosrc}) = ${defBody.length}`, 'the fixture function body is not the defining file body')}
        ${expectRefusal(TBL, '42501', OLD_TEXT)}`,
      expect: 'pass',
    },
    {
      name: 'locked period: the owner SA with a SUBMITTED DMC filing a dated visit is refused with 42501 and the NEW full text (McDonald\'s table)',
      setup: lock.payload,
      inject: SUBMITTED,
      check: `${expectRefusal(TBL, '42501', NEW_TEXT)} ${assert(`${visits(TBL)} = 0`, 'a visit was written into the submitted period')}`,
      expect: 'pass',
    },
    {
      name: 'locked period: the same refusal with the NEW full text on the Planet Sports table',
      setup: lock.payload,
      inject: SUBMITTED,
      check: `${expectRefusal(TBL_PS, '42501', NEW_TEXT)} ${assert(`${visits(TBL_PS)} = 0`, 'a visit was written into the submitted period')}`,
      expect: 'pass',
    },
    {
      name: 'locked period, plain statement: the error output carries the new text (what a direct database writer sees)',
      setup: lock.payload,
      inject: SUBMITTED,
      check: `${asAuth(X.SA)} ${insVisit(TBL)}`,
      expectError: NEW_TEXT,
    },
    {
      name: 'POSITIVE CONTROL: a dated insert into a period whose DMC is a draft is NOT refused after the migration (both tables)',
      setup: lock.payload,
      inject: dmc(DMC, EX.SA, PER),
      check: `${asAuth(X.SA)} ${insVisit(TBL)} ${insVisit(TBL_PS)} ${asPostgres}
        ${assert(`${visits(TBL)} = 1 AND ${visits(TBL_PS)} = 1`, 'the ordinary dated inserts were not written')}`,
      expect: 'pass',
    },
    {
      name: 'idempotent: the migration applied twice leaves ONE occurrence of the new text, none of the old, and the body = the defining body + exactly the delta',
      setup: `${lock.payload}\n${payload}`,
      check: `${assert(`${occurrences(NEW_TEXT)} = 1`, 'the new text must occur exactly once after two runs')}
        ${assert(`position('${OLD_TEXT}' IN ${prosrc}) = 0`, 'the old text is still in the body')}
        ${assert(`length(${prosrc}) = ${defBody.length + DELTA}`, 'the body length is not the defining length plus the delta after two runs')}
        ${assert(`(SELECT count(*) FROM pg_proc WHERE proname = '${FN}') = 1`, 'expected exactly one overload')}
        ${assert(`(SELECT prosecdef FROM pg_proc WHERE proname = '${FN}')`, 'the function is no longer SECURITY DEFINER')}`,
      expect: 'pass',
    },
    {
      name: 'ACL and config survive: EXECUTE is still held by nobody but the owner and the pinned search_path is unchanged after the edit',
      setup: lock.payload,
      check: `${assert(`NOT has_function_privilege('authenticated', 'public.${FN}()', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.${FN}()', 'EXECUTE')`, 'a session role can execute the trigger function')}
        ${assert(`(SELECT proconfig FROM pg_proc WHERE proname = '${FN}') = ARRAY['search_path=""']`, 'proconfig is not the pinned search_path')}`,
      expect: 'pass',
    },

    // ===== CONTROLS: each must FAIL ==============================================================================
    {
      name: 'CONTROL: the anchor edited away beforehand -> the migration raises (the function was edited since: regenerate, do not force)',
      setup: `${lock.payload}\n${anchorGone}`,
      expectError: 'anchor is not in the live body',
    },
    {
      name: 'CONTROL: the anchor present twice in the live body -> the migration raises (exactly one occurrence required)',
      setup: `${lock.payload}\n${anchorTwice}`,
      expectError: 'occurs 2 times',
    },
    {
      name: 'CONTROL: EXECUTE granted to authenticated between the CREATE OR REPLACE and the postconditions (inject cannot reach inside the DO, so the payload is mutated) -> proacl postcondition trips',
      setup: lock.payload,
      payload: grantTamper,
      expectError: 'proacl changed from',
    },
    {
      name: 'CONTROL: the function\'s SET changed in the same place -> proconfig postcondition trips',
      setup: lock.payload,
      payload: configTamper,
      expectError: 'proconfig changed from',
    },
    {
      name: 'CONTROL: both tampers -> ONE raise reporting 2 problems (the list accumulates; a crash in an append cannot pass as a report)',
      setup: lock.payload,
      payload: bothTamper,
      expectError: '(2 problem(s))',
    },
  ],
}
