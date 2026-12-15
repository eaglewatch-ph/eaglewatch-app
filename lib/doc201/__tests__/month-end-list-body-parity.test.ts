// lib/doc201/__tests__/month-end-list-body-parity.test.ts
//
// Migration 20261220100000 adds doc201_expired_items_asof (the row-level twin of doc201_expired_counts_asof) and replaces the nightly freeze
// doc201_freeze_expired_history with a body that also saves the month's list. The counts function must stay the figures' only definition, the twin must
// not drift from it, the freeze must keep the 20261015120000 inserts it was written around, and the table locks the freeze takes for one source snapshot must
// cover every table the counts read. These are source-text tests: each guards a real operational failure named on the test.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8')

const NEW_NAME = '20261220100000_doc201_month_end_list.sql'
const NEW_MIGRATION = read(NEW_NAME)
const COUNTS_MIGRATION_NAME = '20261108140200_doc201_expired_counts_issue_date.sql'
const COUNTS_MIGRATION = read(COUNTS_MIGRATION_NAME)
const KEYS_MIGRATION_NAME = '20270227090000_doc201_doc_keys_helper.sql'
const FREEZE_ORIGIN = read('20261015120000_doc201_expired_history_snapshots.sql')
const ROLLBACK = readFileSync(join(process.cwd(), 'docs/runbooks/2026-11-27-doc201-month-end-list-rollback.sql'), 'utf8')

/** The whole `CREATE OR REPLACE FUNCTION public.<name>(` ... `$$;` statement, header and attribute lines included. */
function functionStatement(sql: string, name: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`)
  expect(start, `CREATE OR REPLACE FUNCTION public.${name} not found`).toBeGreaterThanOrEqual(0)
  const end = sql.indexOf('\n$$;', start)
  expect(end, `end of ${name} body not found`).toBeGreaterThan(start)
  return sql.slice(start, end + '\n$$;'.length)
}

/** The text between `from` (inclusive) and `to` (exclusive). */
function between(text: string, from: string, to: string): string {
  const a = text.indexOf(from)
  expect(a, `"${from}" not found`).toBeGreaterThanOrEqual(0)
  const b = text.indexOf(to, a)
  expect(b, `"${to}" not found after "${from}"`).toBeGreaterThan(a)
  return text.slice(a, b)
}

/** Every `public.<table>` after a FROM or JOIN. */
function tablesRead(sql: string): string[] {
  return [...new Set([...sql.matchAll(/\b(?:FROM|JOIN)\s+public\.([a-z_0-9]+)/g)].map((m) => m[1]))].sort()
}

const countsBody = functionStatement(COUNTS_MIGRATION, 'doc201_expired_counts_asof')
const itemsBody = functionStatement(NEW_MIGRATION, 'doc201_expired_items_asof')
const freezeBody = functionStatement(NEW_MIGRATION, 'doc201_freeze_expired_history')
const repairBody = functionStatement(NEW_MIGRATION, 'doc201_rebuild_expired_items')

describe('doc201_expired_items_asof follows doc201_expired_counts_asof', () => {
  it('the five shared CTEs (c, episode_members, fallback_candidates, fallback_members, scope) are the counts function\'s, byte for byte', () => {
    // Catches: the twin's membership rules drifting from the counts, which makes every month's list "unavailable" (or, worse, a different population).
    const shared = (body: string, next: string) => between(body, 'WITH c AS (', next)
    expect(shared(itemsBody, '  doc_rows AS (')).toBe(shared(countsBody, '  doc_counts AS ('))
    expect(shared(countsBody, '  doc_counts AS (').split('\n  ),\n').length).toBe(5 + 1) // five CTEs, the last one's close left in the tail
  })

  it('the two row arms keep the counts arms\' document-key list and cutoff predicates', () => {
    // Catches: a row arm that quietly narrows or widens what counts as outstanding.
    const keys = "dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')"
    expect(countsBody).toContain(keys)
    expect(itemsBody).toContain(keys)
    const issuePredicate = 'COALESCE(ev.new_issue_date,'
    // two predicates per arm in the counts function (arm WHERE); the items function repeats each once more in the lateral event pick
    expect(itemsBody.split(issuePredicate).length - 1).toBe(2 * (countsBody.split(issuePredicate).length - 1))
  })

  it('20270227090000 is still the LATEST migration that defines doc201_expired_counts_asof, and it changed only the key list', () => {
    // Catches: a later counts change that the items twin would silently not follow (the freeze would then mismatch every month, or save a wrong list).
    // 20270227090000 moved the seven-key IN list into public.doc201_doc_keys() for BOTH functions, and nothing else.
    const definers = readdirSync(MIGRATIONS)
      .filter((f) => f.endsWith('.sql'))
      .filter((f) => /CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+public\.doc201_expired_counts_asof\s*\(/i.test(read(f)))
      .sort()
    expect(definers.at(-1)).toBe(KEYS_MIGRATION_NAME)
    const keys = "dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')"
    const helper = 'dt.key = ANY (public.doc201_doc_keys())'
    const keysMigration = read(KEYS_MIGRATION_NAME)
    expect(functionStatement(keysMigration, 'doc201_expired_counts_asof')).toBe(countsBody.split(keys).join(helper))
    expect(functionStatement(keysMigration, 'doc201_expired_items_asof')).toBe(itemsBody.split(keys).join(helper))
  })

  it('the new migration does not redefine the counts function', () => {
    // Catches: the figures' definition moving on the night November is saved for good.
    expect(NEW_MIGRATION).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+public\.doc201_expired_counts_asof/i)
  })
})

describe('the new freeze body keeps the 20261015120000 freeze', () => {
  const oldFreeze = functionStatement(FREEZE_ORIGIN, 'doc201_freeze_expired_history')

  it('signature, SECURITY DEFINER, search_path, advisory lock and the month loop are the original text', () => {
    // Catches: a changed signature / lock / loop that the pg_cron job or the "frozen months never move" rule relies on.
    expect(between(freezeBody, 'CREATE OR REPLACE FUNCTION', 'DECLARE')).toBe(between(oldFreeze, 'CREATE OR REPLACE FUNCTION', 'DECLARE'))
    const lock = "PERFORM pg_advisory_xact_lock(hashtext('doc201_freeze_expired_history'));"
    expect(oldFreeze).toContain(lock)
    expect(freezeBody).toContain(lock)
    const loopHead = between(oldFreeze, '  FOR v_month IN', '    v_next :=')
    expect(freezeBody).toContain(loopHead)
  })

  it('the marker insert and the counts insert are the original text, verbatim', () => {
    // Catches: November's totals changing, or a month with a marker being rewritten, because the new body re-typed the inserts.
    const inserts = between(oldFreeze, '    INSERT INTO public.doc201_expired_history_months', '    v_frozen := v_frozen + 1;')
    expect(inserts).toContain('INSERT INTO public.doc201_expired_history_snapshots')
    expect(freezeBody).toContain(inserts)
  })

  it('calls the items helper, and carries the original grants', () => {
    expect(freezeBody).toContain('doc201_month_items_write')
    expect(NEW_MIGRATION).toContain('REVOKE ALL ON FUNCTION public.doc201_freeze_expired_history(date) FROM PUBLIC, anon, authenticated;')
    expect(NEW_MIGRATION).toContain('GRANT EXECUTE ON FUNCTION public.doc201_freeze_expired_history(date) TO service_role;')
  })

  it('the rollback runbook\'s freeze body and comment are the 20261015120000 ones', () => {
    // Catches: a rollback that restores some other body (the runbook is hand-run under pressure, with no review of its own).
    expect(functionStatement(ROLLBACK, 'doc201_freeze_expired_history')).toBe(oldFreeze)
    const comment = (sql: string) => between(sql, 'COMMENT ON FUNCTION public.doc201_freeze_expired_history(date) IS', ';\n')
    expect(comment(ROLLBACK)).toBe(comment(FREEZE_ORIGIN))
    expect(ROLLBACK).toContain('REVOKE ALL ON FUNCTION public.doc201_freeze_expired_history(date) FROM PUBLIC, anon, authenticated;')
    expect(ROLLBACK).toContain('GRANT EXECUTE ON FUNCTION public.doc201_freeze_expired_history(date) TO service_role;')
    expect(ROLLBACK).toMatch(/DROP FUNCTION IF EXISTS public\.doc201_rebuild_expired_items\(date, uuid\)/)
  })
})

describe('the freeze\'s table locks cover every table the figures read', () => {
  const lockList = (body: string): string[] => {
    const m = /LOCK TABLE\s+([\s\S]*?)\s+IN SHARE MODE;/.exec(body)
    expect(m, 'LOCK TABLE ... IN SHARE MODE not found').not.toBeNull()
    return m![1].split(',').map((t) => t.trim().replace(/^public\./, ''))
  }
  const locked = lockList(freezeBody)

  it('every public table the counts function reads (and detachments, whose names the list saves) is in the freeze\'s LOCK TABLE list', () => {
    // Catches: a table missed now, or added to the counts later, which re-opens the gap between the counts insert and the items insert.
    for (const t of [...tablesRead(countsBody), 'detachments']) expect(locked, t).toContain(t)
  })

  it('the same for every table the items function reads', () => {
    // Catches: the twin reading a table the freeze does not freeze.
    for (const t of tablesRead(itemsBody)) expect(locked, t).toContain(t)
  })

  it('the lock order follows the real writers: employees, records, detachments, episodes, status audit, events, document types', () => {
    // Catches: a reordered list that can deadlock a user's write against the freeze (employees -> episodes; records -> events).
    expect(locked).toEqual([
      'employees',
      'employee_document_records',
      'detachments',
      'employee_employment_episodes',
      'employees_status_audit',
      'employee_document_events',
      'document_types',
    ])
  })

  it('the freeze takes the locks only inside the yield-and-retry sub-block, with a 500 ms lock_timeout, and restores the caller\'s value', () => {
    // Catches: an unbounded lock wait that lets the freeze (not the user's write) win a deadlock, or a lock_timeout left changed for the rest of the transaction.
    expect(freezeBody).toContain("set_config('lock_timeout', '500ms', true)")
    expect(freezeBody).toContain('FOR v_attempt IN 1..10 LOOP')
    expect(freezeBody).toContain('WHEN lock_not_available OR deadlock_detected')
    expect(freezeBody).toContain("set_config('lock_timeout', v_lt, true)")
    expect(freezeBody).toContain('EXCEPTION WHEN OTHERS OR query_canceled')
  })

  it('the repair takes NO table lock (one statement = one snapshot) and only tries the advisory lock', () => {
    // Catches: a repair that waits on the seven tables from the 8 s PostgREST window, or waits on the freeze instead of answering busy.
    expect(repairBody).not.toMatch(/LOCK TABLE/i)
    expect(repairBody).toContain("pg_try_advisory_xact_lock(hashtext('doc201_freeze_expired_history'))")
  })
})

describe('doc201_month_end_list: 20270119120000 replaces the page read with the "moved" kind (#2980)', () => {
  const MOVED_NAME = '20270119120000_doc201_month_end_list_moved.sql'
  const MOVED = read(MOVED_NAME)
  const SIG = 'public.doc201_month_end_list(date, date, text[], uuid, text, text, integer, integer)'
  const oldBody = functionStatement(NEW_MIGRATION, 'doc201_month_end_list')
  const newBody = functionStatement(MOVED, 'doc201_month_end_list')

  it('is the LATEST migration that defines the function', () => {
    // Catches: a later redefinition (or this one sorting before the original) silently undoing the moved rule.
    const definers = readdirSync(MIGRATIONS)
      .filter((f) => f.endsWith('.sql'))
      .filter((f) => /CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+public\.doc201_month_end_list\s*\(/i.test(read(f)))
      .sort()
    expect(definers.at(-1)).toBe(MOVED_NAME)
  })

  it('keeps the original header (signature, INVOKER, search_path) and carries the original REVOKE / GRANT', () => {
    // Catches: a replacement that drops SET search_path or the grants (hard rules h28 / h33): the page read would become callable by anon / PUBLIC or unpinned.
    const header = (b: string) => between(b, 'CREATE OR REPLACE FUNCTION', 'AS $$')
    expect(header(newBody)).toBe(header(oldBody))
    expect(newBody).toContain('SECURITY INVOKER')
    expect(newBody).toContain('SET search_path = public')
    expect(MOVED).toContain(`REVOKE ALL ON FUNCTION ${SIG} FROM PUBLIC, anon;`)
    expect(MOVED).toContain(`GRANT EXECUTE ON FUNCTION ${SIG} TO authenticated, service_role;`)
    expect(MOVED).not.toMatch(/^\s*DROP\s/im)
  })

  it('the moved arm sits after deleted / left and before pending, for non-LESC only, and decides from the read scope, not row presence', () => {
    // Catches: moved placed after pending / renewed (a transferred guard shown as outstanding or renewed to the old supervisor) or applied to LESC (always readable).
    const order = ["WHEN e.id IS NULL THEN 'deleted'", "THEN 'left'", "THEN 'moved'", "THEN 'pending'", "THEN 'renewed'", "ELSE 'outstanding'"]
    const at = order.map((s) => newBody.indexOf(s))
    expect(at.every((i) => i >= 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    expect(newBody).toContain("i.doc_key <> 'lesc' AND e.detachment_id IS DISTINCT FROM i.detachment_id AND NOT public.doc201_caller_reads_guard_docs(i.employee_id) THEN 'moved'")
    // Catches: a caller that bypasses RLS (service role) being told 'moved' for a readable record: the scope helper must carry the row_security_active arm.
    expect(MOVED).toContain("row_security_active(''public.employee_document_records''::regclass)")
    // Catches: a row-presence test (an admin on a transferred guard whose record was deleted would read 'moved' and the outstanding report would drop it).
    expect(newBody).not.toContain('found')
  })

  it('is marked apply-after-deploy on its first line, and the scope function is the live edr_read predicate (counted replace, INVOKER, closed ACL)', () => {
    // Catches: the function auto-applying before the app that understands 'moved' is live (every affected month's report errors), or a scope function that drifted from edr_read.
    expect(MOVED.split('\n')[0]).toBe('-- pipeline: apply-after-deploy')
    expect(MOVED).toContain("p.policyname = 'edr_read'")
    expect(MOVED).toContain("RAISE EXCEPTION 'doc201_caller_reads_guard_docs: edr_read does not mention %'")
    expect(MOVED).toContain('SECURITY INVOKER SET search_path = public')
    expect(MOVED).toContain('REVOKE ALL ON FUNCTION public.doc201_caller_reads_guard_docs(uuid) FROM PUBLIC, anon;')
    expect(MOVED).toContain('GRANT EXECUTE ON FUNCTION public.doc201_caller_reads_guard_docs(uuid) TO authenticated, service_role;')
  })
})
