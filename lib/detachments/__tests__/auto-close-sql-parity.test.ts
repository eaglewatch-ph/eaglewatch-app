import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { APPLIED_LOAN_REVIEW_STATUSES, AUTO_CLOSE_HOLD_ORDER, AUTO_CLOSE_RPC_ONLY_HOLDS, AUTO_CLOSE_RPC_ONLY_HOLD_TEXT, STORE_RESTORING_MOVEMENT_TYPES } from '@/lib/detachments/auto-close'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'

// auto_close_ended_detachment() repeats two status lists in SQL (hold `guards_posted` and the candidate's active
// statuses). They must equal the TS constants the nightly job's classifier uses, or the job and the function disagree.
// The CURRENT body is the one in 20261122100100 (auto-close PR 2b: it supersedes 20261111230000, which supersedes the body shipped in
// 20261110140000; both older files are untouched because they are already on production). The older files are read only to prove the
// guards_posted lists never drift apart and that the marker / gate pieces they define are still the ones the runner expects.
const SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/20261122100100_detachment_auto_close_followups.sql'),
  'utf8',
)
const PRIOR_SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/20261111230000_detachment_auto_close_staffing_recheck.sql'),
  'utf8',
)
const ORIGINAL_SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/20261110140000_detachment_auto_close.sql'),
  'utf8',
)

// The quoted values of the one `<anchor> ('a', 'b', …)` list; the anchor must occur exactly once.
function listAfter(anchor: string): string[] {
  const parts = SQL.split(anchor)
  expect(parts.length, `"${anchor}" must appear exactly once in the migration`).toBe(2)
  const m = /^\s*\(([^)]*)\)/.exec(parts[1])
  expect(m, `no value list after "${anchor}"`).not.toBeNull()
  return [...m![1].matchAll(/'([^']+)'/g)].map((x) => x[1])
}

// The quoted values of EVERY `<anchor> ('a', 'b', …)` list in the migration (the guards_posted list occurs twice: hold 4 and the
// post-lock re-check).
function listsAfter(text: string, anchor: string): string[][] {
  const parts = text.split(anchor).slice(1)
  return parts.map((part) => {
    const m = /^\s*\(([^)]*)\)/.exec(part)
    expect(m, `no value list after "${anchor}"`).not.toBeNull()
    return [...m![1].matchAll(/'([^']+)'/g)].map((x) => x[1])
  })
}

// The quoted values of the first `<anchor> (…)` list inside a slice of the SQL.
function valuesIn(slice: string, anchor: string): string[] {
  const i = slice.indexOf(anchor)
  expect(i, `"${anchor}" must occur in the hold`).toBeGreaterThanOrEqual(0)
  const m = /^\s*\(([^)]*)\)/.exec(slice.slice(i + anchor.length))
  expect(m, `no value list after "${anchor}"`).not.toBeNull()
  return [...m![1].matchAll(/'([^']+)'/g)].map((x) => x[1])
}

describe('auto_close_ended_detachment ↔ TS status constants', () => {
  it('the guards_posted hold is judged twice (R6-B1: hold 4 and the re-check after the last lock wait), both with the TS list', () => {
    const lists = listsAfter(SQL, 'e.status IS NULL OR e.status NOT IN')
    expect(lists.length, 'hold 4 and its post-lock re-check').toBe(2)
    for (const l of lists) expect([...l].sort()).toEqual([...EMPLOYEE_INACTIVE_STATUSES].sort())
    // the re-check sits AFTER the final IDOF re-read (the last lock wait) and before the close; hold 4 sits before both
    const hold4 = SQL.indexOf("'guards_posted'::text")
    const finalIdof = SQL.indexOf('FOR SHARE) r;')
    const recheck = SQL.indexOf("'guards_posted'::text", hold4 + 1)
    const close = SQL.indexOf('public.set_detachment_status(')
    expect(hold4).toBeGreaterThan(0)
    expect(hold4).toBeLessThan(finalIdof)
    expect(recheck).toBeGreaterThan(finalIdof)
    expect(recheck).toBeLessThan(close)
    expect(SQL.split("'guards_posted'::text").length - 1).toBe(2)
    // the body shipped in 20261110140000 carried the same list (hold 4 only)
    expect(listsAfter(ORIGINAL_SQL, 'e.status IS NULL OR e.status NOT IN')[0].sort()).toEqual([...EMPLOYEE_INACTIVE_STATUSES].sort())
  })

  it('the store\'s employees rows are locked FOR SHARE NOWAIT (id order) after the advisory lock and BEFORE the detachment row FOR UPDATE NOWAIT, in a narrow handler that answers busy (R7-B1)', () => {
    const fnStart = SQL.indexOf('CREATE OR REPLACE FUNCTION public.auto_close_ended_detachment(')
    const fn = SQL.slice(fnStart, SQL.indexOf('END $$;', fnStart))
    const advisory = fn.indexOf("pg_advisory_xact_lock(hashtext('store_group_renumber'))")
    const empLock = fn.indexOf('WHERE e.detachment_id = p_id ORDER BY e.id FOR SHARE NOWAIT) l;')
    const detLock = fn.indexOf('FROM public.detachments d WHERE d.id = p_id FOR UPDATE NOWAIT;')
    const handler = fn.indexOf('EXCEPTION WHEN lock_not_available THEN')
    const busy = fn.indexOf("'busy'::text")
    expect(advisory).toBeGreaterThan(0)
    expect(empLock).toBeGreaterThan(advisory)
    expect(detLock).toBeGreaterThan(empLock)
    // the handler wraps exactly those two lock statements and nothing after them (every other error still rolls the call back)
    expect(handler).toBeGreaterThan(detLock)
    expect(busy).toBeGreaterThan(handler)
    expect(fn.slice(fn.lastIndexOf('BEGIN', empLock), handler)).not.toMatch(/idof_entries|set_detachment_status/)
    expect(fn.split('EXCEPTION WHEN').length - 1, 'one handler only').toBe(1)
    // the cron never waits on an employees / detachments row: no un-NOWAIT lock on either table anywhere in the body
    const code = fn.replace(/--.*$/gm, '')
    expect(code.split('FOR SHARE').length - 1, 'FOR SHARE: employees NOWAIT and IDOF (no payroll-period lock any more)').toBe(2)
    expect(code).not.toMatch(/payroll_periods|period_open|period_unknown/)
    expect(code.split('FOR SHARE NOWAIT').length - 1).toBe(1)
    expect(code.split('FOR UPDATE').length - 1).toBe(1)
    expect(code.split('FOR UPDATE NOWAIT').length - 1).toBe(1)
    // the waits that remain (advisory, IDOF) are bounded, same as #1803's funnel RPCs
    expect(fn.slice(0, fn.indexOf('AS $$'))).toContain("SET lock_timeout = '5s'")
  })

  it('every hold key the SQL function answers is a TS hold (scan order) or a declared RPC-only hold, and the reverse (R7-B1: busy)', () => {
    const fnStart = SQL.indexOf('CREATE OR REPLACE FUNCTION public.auto_close_ended_detachment(')
    const fn = SQL.slice(fnStart, SQL.indexOf('END $$;', fnStart))
    const sqlKeys = new Set([...fn.matchAll(/'held'::text, '([a-z_0-9]+)'::text/g)].map((m) => m[1]))
    // 'grace' is decided in the scan only (a day count against today); every other scan hold is re-judged in SQL
    const expected = new Set<string>([...AUTO_CLOSE_HOLD_ORDER.filter((k) => k !== 'grace'), ...AUTO_CLOSE_RPC_ONLY_HOLDS])
    expect([...sqlKeys].sort()).toEqual([...expected].sort())
    expect([...AUTO_CLOSE_RPC_ONLY_HOLDS].sort()).toEqual(['busy', 'not_candidate', 'stale', 'writer_guard_missing'])
    expect(Object.keys(AUTO_CLOSE_RPC_ONLY_HOLD_TEXT).sort()).toEqual([...AUTO_CLOSE_RPC_ONLY_HOLDS].sort())
    for (const k of AUTO_CLOSE_RPC_ONLY_HOLDS) expect(fn, k).toContain("'" + k + "'::text")
  })

  it('the 20261111230000 body\'s inline writer-guard gate (R8-B1) names the exact #1803 helper signature and runs before the first lock', () => {
    const fnStart = PRIOR_SQL.indexOf('CREATE OR REPLACE FUNCTION public.auto_close_ended_detachment(')
    const fn = PRIOR_SQL.slice(fnStart, PRIOR_SQL.indexOf('END $$;', fnStart))
    const code = fn.replace(/--.*$/gm, '')
    const gate = code.indexOf("to_regprocedure('public.gm_closed_store_conflict(text,uuid,text,uuid,boolean)') IS NULL")
    expect(gate).toBeGreaterThan(0)
    expect(code.indexOf("'writer_guard_missing'::text")).toBeGreaterThan(gate)
    for (const lock of ['pg_advisory_xact_lock', 'FOR SHARE', 'FOR UPDATE']) expect(code.indexOf(lock), lock).toBeGreaterThan(code.indexOf("'writer_guard_missing'::text"))
    // the signature must be the one #1803 creates (text, uuid, text, uuid, boolean)
    expect(PRIOR_SQL).toContain("public.gm_closed_store_conflict(text,uuid,text,uuid,boolean)")
  })

  it('the 20261111230000 body, #1830 (R9-F2): the gate also requires gm_commit_transition(jsonb) and gm_file_movement(jsonb) to exist and to reference the helper, before the first lock', () => {
    const fnStart = PRIOR_SQL.indexOf('CREATE OR REPLACE FUNCTION public.auto_close_ended_detachment(')
    const code = PRIOR_SQL.slice(fnStart, PRIOR_SQL.indexOf('END $$;', fnStart)).replace(/--.*$/gm, '')
    const gateEnd = code.indexOf("'writer_guard_missing'::text")
    const gate = code.slice(0, gateEnd)
    expect(gate).toContain("to_regprocedure('public.gm_commit_transition(jsonb)') IS NULL")
    expect(gate).toContain("to_regprocedure('public.gm_file_movement(jsonb)') IS NULL")
    expect(gate).toContain("p.prosrc NOT LIKE '%gm_closed_store_conflict%'")
    // the two writer signatures are the live ones (the files that define them)
    for (const [file, sig] of [
      ['20261108120200_gm_commit_transition_expected_status.sql', 'public.gm_commit_transition(p jsonb)'],
      ['20261108120000_gm_file_movement.sql', 'public.gm_file_movement(p jsonb)'],
    ]) {
      expect(readFileSync(join(process.cwd(), 'supabase/migrations', file), 'utf8')).toContain('CREATE OR REPLACE FUNCTION ' + sig)
    }
    for (const lock of ['pg_advisory_xact_lock', 'FOR SHARE', 'FOR UPDATE']) expect(code.indexOf(lock), lock).toBeGreaterThan(gateEnd)
  })

  it('auto-close PR 2b: the new body calls the shared gate twin before its first lock and repeats none of the gate facts inline', () => {
    const fnStart = SQL.indexOf('CREATE OR REPLACE FUNCTION public.auto_close_ended_detachment(')
    const code = SQL.slice(fnStart, SQL.indexOf('END $$;', fnStart)).replace(/--.*$/gm, '')
    const call = code.indexOf('IF NOT public.detachment_auto_close_writer_guard_ready() THEN')
    expect(call).toBeGreaterThan(0)
    expect(code.indexOf("'writer_guard_missing'::text")).toBeGreaterThan(call)
    for (const lock of ['pg_advisory_xact_lock', 'FOR SHARE', 'FOR UPDATE']) expect(code.indexOf(lock), lock).toBeGreaterThan(code.indexOf("'writer_guard_missing'::text"))
    expect(code).not.toContain('to_regprocedure')
    expect(code).not.toContain('gm_closed_store_conflict')
  })

  it('R9-F1 / PR 2b: the body marker is replaced by 20261122100100, derives 3 for the new body (2 = inline-gate body, 1 = else), is service_role only and is asserted by the postcondition', () => {
    const m = /CREATE OR REPLACE FUNCTION public\.detachment_auto_close_body_version\(\)\s+RETURNS int\s+LANGUAGE sql STABLE SECURITY INVOKER\s+SET search_path = public, pg_temp\s+AS \$\$[\s\S]*?\$\$;/.exec(SQL)
    expect(m, 'marker definition in the new migration').not.toBeNull()
    const def = m![0]
    expect(def).toContain("strpos(p.prosrc, '''writer_guard_missing''::text') > 0")
    expect(def).toContain("strpos(p.prosrc, 'public.detachment_auto_close_writer_guard_ready()') > 0")
    expect(def).toContain("strpos(p.prosrc, '''created_after''::text') > 0")
    expect(def).toMatch(/\) THEN 3\b/)
    expect(def).toMatch(/\) THEN 2\b/)
    expect(def).toMatch(/ELSE 1 END/)
    // the runner and the Anomalies card share the check (auto-close-readiness.ts) and require exactly the version the new body answers
    const readiness = readFileSync(join(process.cwd(), 'lib/detachments/auto-close-readiness.ts'), 'utf8')
    expect(readiness).toContain("export const BODY_VERSION_RPC = 'detachment_auto_close_body_version'")
    expect(readiness).toContain('export const MIN_BODY_VERSION = 3')
    expect(readFileSync(join(process.cwd(), 'lib/detachments/auto-close-run.ts'), 'utf8')).toContain('await checkBodyVersion(sb)')
    expect(SQL).toContain('REVOKE ALL ON FUNCTION public.detachment_auto_close_body_version() FROM PUBLIC, anon, authenticated;')
    expect(SQL).toContain('GRANT EXECUTE ON FUNCTION public.detachment_auto_close_body_version() TO service_role;')
    const post = SQL.slice(SQL.lastIndexOf('DO $$'))
    for (const needle of ["'s'", 'anon can EXECUTE detachment_auto_close_body_version', 'authenticated can EXECUTE detachment_auto_close_body_version',
      'service_role cannot EXECUTE detachment_auto_close_body_version', 'PUBLIC can EXECUTE detachment_auto_close_body_version', 'must return 3']) {
      expect(post, needle).toContain(needle)
    }
    // the older migrations (already on production) never answer 3: that is exactly what the runner detects
    expect(ORIGINAL_SQL).not.toContain('detachment_auto_close_body_version')
    expect(PRIOR_SQL).toContain('THEN 2 ELSE 1 END')
    expect(PRIOR_SQL).toMatch(/ROLLBACK \(R10-F1\)\. Drop public\.detachment_auto_close_body_version\(\) FIRST/)
    expect(SQL).toMatch(/drop detachment_auto_close_body_version\(\) FIRST/)
  })

  it('a NULL employee status counts as posted in BOTH the SQL hold and the TS reader', () => {
    expect(SQL).toContain('(e.status IS NULL OR e.status NOT IN')
    const reader = readFileSync(join(process.cwd(), 'lib/detachments/auto-close.ts'), 'utf8')
    expect(reader).toContain('.or(`status.is.null,status.not.in.(${EMPLOYEE_INACTIVE_STATUSES.join(\',\')})`)')
  })

  it('the loan hold uses the same predicates in SQL and in the TS reader', () => {
    const sqlHold = SQL.slice(SQL.indexOf('Hold 4b guard_on_loan'), SQL.indexOf("'guard_on_loan'::text"))
    for (const frag of ["m.movement_type = 'on_duty_borrowed'", 'm.applied_to_status = true', 'm.returned_at IS NULL', 'm.prior_detachment_id = p_id']) {
      expect(sqlHold, frag).toContain(frag)
    }
    // R3-F1: a loan the roster / stats import filed as a return (roster_import_movements.status_audit_id) is not counted, in both
    expect(sqlHold).toContain('NOT EXISTS (SELECT 1 FROM public.roster_import_movements i')
    expect(sqlHold).toContain('i.movement_id = m.id AND i.status_audit_id IS NOT NULL')
    // R2-B1: every review_status that applies a loan, identical in SQL and the TS constant the reader filters with
    expect(valuesIn(sqlHold, 'm.review_status IN').sort()).toEqual([...APPLIED_LOAN_REVIEW_STATUSES].sort())
    expect([...APPLIED_LOAN_REVIEW_STATUSES].sort()).toEqual(['acknowledged', 'borrowed', 'flagged'])
    const reader = readFileSync(join(process.cwd(), 'lib/detachments/auto-close.ts'), 'utf8')
    for (const frag of [".eq('movement_type', 'on_duty_borrowed')", ".eq('applied_to_status', true)", ".in('review_status', [...APPLIED_LOAN_REVIEW_STATUSES])", ".is('returned_at', null)", ".in('prior_detachment_id', chunk)",
      ".from('roster_import_movements').select('movement_id').not('status_audit_id', 'is', null).in('movement_id', chunk)",
      'loans.filter((l) => !filedReturns.has(l.id))']) {
      expect(reader, frag).toContain(frag)
    }
  })

  it('the movement_disputed hold uses the same predicates in SQL and in the TS reader (R2-F1)', () => {
    const sqlHold = SQL.slice(SQL.indexOf('Hold 4c movement_disputed'), SQL.indexOf("'movement_disputed'::text"))
    for (const frag of [
      "m.review_status = 'flagged'", 'm.applied_to_status = true',
      "NOT (m.movement_type = 'on_duty_borrowed' AND m.returned_at IS NULL AND m.prior_detachment_id = p_id)",
      'm.prior_detachment_id = p_id', 'm.prior_status IS NULL OR m.prior_status NOT IN', 'e.id = m.guard_id AND e.detachment_id = p_id',
    ]) {
      expect(sqlHold, frag).toContain(frag)
    }
    // the types whose revert restores the prior store, and (negated) the types judged by the guard's current store
    expect(valuesIn(sqlHold, 'm.movement_type IN').sort()).toEqual([...STORE_RESTORING_MOVEMENT_TYPES].sort())
    expect(valuesIn(sqlHold, 'm.movement_type NOT IN').sort()).toEqual([...STORE_RESTORING_MOVEMENT_TYPES].sort())
    expect(valuesIn(sqlHold, 'm.prior_status NOT IN').sort()).toEqual([...EMPLOYEE_INACTIVE_STATUSES].sort())
    const reader = readFileSync(join(process.cwd(), 'lib/detachments/auto-close.ts'), 'utf8')
    for (const frag of [
      ".eq('review_status', 'flagged').eq('applied_to_status', true)",
      ".in('movement_type', [...STORE_RESTORING_MOVEMENT_TYPES])",
      ".not('movement_type', 'in',",
      "m.movement_type === 'on_duty_borrowed' && m.returned_at === null",
      'm.prior_status === null || !inactive.has(m.prior_status)',
      // R3-F2: movements first, then only their guards' store (SQL: EXISTS employees e WHERE e.id = m.guard_id AND e.detachment_id = p_id)
      ".from('employees').select('id, detachment_id').in('id', chunk)",
      'candidateSet.has(store)',
    ]) {
      expect(reader, frag).toContain(frag)
    }
  })

  it('active detachment statuses equal DETACHMENT_ACTIVE_STATUSES', () => {
    const sql = listAfter('v_det.status NOT IN')
    expect([...sql].sort()).toEqual([...DETACHMENT_ACTIVE_STATUSES].sort())
  })

  it('T3: reactivated_after is EXISTS terminated -> active (same list as the TS reader), created_after is EXISTS old_status IS NULL; both compare PHT dates to lastEnd', () => {
    const fnStart = SQL.indexOf('CREATE OR REPLACE FUNCTION public.auto_close_ended_detachment(')
    const code = SQL.slice(fnStart, SQL.indexOf('END $;', fnStart)).replace(/--.*$/gm, '')
    const hold6 = code.slice(code.indexOf('FROM public.detachment_status_history h'), code.indexOf("'reactivated_after'::text"))
    expect(hold6).toContain("h.old_status = 'terminated'")
    expect(valuesIn(hold6, 'h.new_status IN').sort()).toEqual([...DETACHMENT_ACTIVE_STATUSES].sort())
    expect(hold6).toContain('public.pht_date_of(h.changed_at) > v_last')
    const hold6b = code.slice(code.indexOf("'reactivated_after'::text"), code.indexOf("'created_after'::text"))
    expect(hold6b).toContain('h.old_status IS NULL')
    expect(hold6b).toContain('public.pht_date_of(h.changed_at) > v_last')
    const reader = readFileSync(join(process.cwd(), 'lib/detachments/auto-close.ts'), 'utf8')
    expect(reader).toContain("h.old_status === 'terminated' && h.new_status != null && ACTIVE_STATUSES.includes(h.new_status)")
    expect(reader).toContain('h.old_status == null ? createdAt')
  })
})

// #1893: the Anomalies card asks a read-only twin of the close function's writer-guard gate instead of probing the mutating RPC.
describe('detachment_auto_close_writer_guard_ready() (#1893)', () => {
  const READY_SQL = readFileSync(
    join(process.cwd(), 'supabase/migrations/20270128120000_gm_filing_core.sql'),
    'utf8',
  )
  const fnBody = (sql: string, header: string) => {
    const start = sql.indexOf(header)
    expect(start, header).toBeGreaterThan(0)
    return sql.slice(start, sql.indexOf('$$;', sql.indexOf('AS $$', start) + 5)).replace(/--.*$/gm, '')
  }

  // #2900 PR 5 restated the twin (20270128120000): the writers are the single-filing CORE and gm_commit_transition (both must carry the closed-store call) and the three filing wrappers
  // (which must call the core). The close function calls the twin, so the facts live in this one place.
  it('carries the gate facts and takes no lock', () => {
    const twin = fnBody(READY_SQL, 'CREATE OR REPLACE FUNCTION public.detachment_auto_close_writer_guard_ready()')
    for (const frag of [
      "to_regprocedure('public.gm_closed_store_conflict(text,uuid,text,uuid,boolean)')",
      "to_regprocedure('public.gm_commit_transition(jsonb)')",
      "to_regprocedure('public._gm_file_movement_core(jsonb)')",
      "to_regprocedure('public.gm_file_movement(jsonb)')",
      "to_regprocedure('public.gm_file_movement_if_unassigned(jsonb)')",
      "to_regprocedure('public.gm_file_relief_coverage(jsonb,jsonb)')",
      "p.prosrc NOT LIKE '%gm_closed_store_conflict%'",
      "p.prosrc NOT LIKE '%_gm_file_movement_core%'",
    ]) {
      expect(twin, frag).toContain(frag)
    }
    for (const lock of ['pg_advisory', 'FOR SHARE', 'FOR UPDATE', 'INSERT', 'UPDATE ']) expect(twin, lock).not.toContain(lock)
    expect(READY_SQL).toContain('STABLE SECURITY INVOKER')
    expect(READY_SQL).toContain('REVOKE ALL ON FUNCTION public.detachment_auto_close_writer_guard_ready() FROM PUBLIC, anon, authenticated;')
    expect(READY_SQL).toContain('GRANT EXECUTE ON FUNCTION public.detachment_auto_close_writer_guard_ready() TO service_role;')
    // the PR 2b body calls the twin instead of repeating the facts
    expect(fnBody(SQL, 'CREATE OR REPLACE FUNCTION public.auto_close_ended_detachment(')).toContain('public.detachment_auto_close_writer_guard_ready()')
    // the close function is not redefined by this migration
    expect(READY_SQL).not.toMatch(/(CREATE|ALTER|DROP)[^;]*FUNCTION public\.auto_close_ended_detachment/)
  })

  it('the card probe calls the twin and never the mutating close RPC', () => {
    const readiness = readFileSync(join(process.cwd(), 'lib/detachments/auto-close-readiness.ts'), 'utf8')
    expect(readiness).toContain("export const WRITER_GUARD_READY_RPC = 'detachment_auto_close_writer_guard_ready'")
    expect(readiness).not.toContain("rpc('auto_close_ended_detachment'")
    expect(readiness).not.toContain('NIL_UUID')
  })
})
