// lib/mcdo-stores/__tests__/roving-rollback-runbook.test.ts
//
// docs/runbooks/2026-12-28-mcdo-roving-rollback.sql is hand-run on prod, long after the lock-order migration (20270116100200, #2550) fixed the order its restore steps
// take locks in. The runbook's steps (a) and (c) are comments the owner pastes, so a drift in their text is invisible to every database test. This pins the text that
// matters: a recovery that takes posts or reports before the store rows deadlocks against a link or a store save (the stores come first everywhere else), and one that
// skips the newest-first rollback order or a roll-forward migration leaves bodies of different eras behind. The import fence and revert function (20270120130000) are named in the order, the
// roll-forward and the catalog check: an operator who redeploys the import app with either missing sees the new confirm refused or Undo fail only in production.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const RUNBOOK = readFileSync(join(process.cwd(), 'docs/runbooks/2026-12-28-mcdo-roving-rollback.sql'), 'utf8')
const idx = (needle: string, from = 0) => RUNBOOK.indexOf(needle, from)

describe('2026-12-28 roving rollback runbook, lock order of the roll-forward steps', () => {
  it('(c) key-shares the backed-up stores before it locks the backed-up posts', () => {
    const stores = idx('select 1 from public.mcdo_stores s where s.id in (select mcdo_store_id from backups.mcdo_roving_rollback_list) order by s.id for key share;')
    const posts = idx('select 1 from public.detachments d where d.id in (select detachment_id from backups.mcdo_roving_rollback_list) order by d.id for no key update;')
    expect(stores).toBeGreaterThan(0)
    expect(posts).toBeGreaterThan(stores)
  })

  it('(a) key-shares the pick stores before it locks the reports', () => {
    const stores = idx('select 1 from public.mcdo_stores s where s.id in (select mcdo_store_id from backups.mcdo_roving_rollback_picks) order by s.id for key share;')
    const reports = idx('select 1 from public.guard_uirs g where g.id in (select uir_id from backups.mcdo_roving_rollback_picks) order by g.id for no key update;')
    expect(stores).toBeGreaterThan(0)
    expect(reports).toBeGreaterThan(stores)
  })

  it('names the newest-first rollback order before this file', () => {
    const audit = idx('2027-01-22-mcdo-import-commit-audit-rollback.sql')
    const fence = idx('2027-01-20-mcdo-import-fence-rollback.sql')
    const newest = idx('2027-01-20-mcdo-import-commit-rollback.sql')
    const first = idx('2027-01-18-mcdo-save-expected-rollback.sql')
    expect(audit).toBeGreaterThan(0)
    expect(fence).toBeGreaterThan(audit)
    expect(newest).toBeGreaterThan(fence)
    expect(first).toBeGreaterThan(newest)
    const a = idx('2027-01-16-mcdo-roving-lock-order-rollback.sql')
    expect(first).toBeGreaterThan(0)
    expect(a).toBeGreaterThan(first)
    const b = idx('2027-01-12-mcdo-store-edit-keeps-unchanged-rollback.sql')
    const c = idx('2027-01-08-mcdo-keep-unchanged-pick-held-rollback.sql')
    expect(a).toBeGreaterThan(0)
    expect(b).toBeGreaterThan(a)
    expect(c).toBeGreaterThan(b)
  })

  it('(b) re-applies all eight migrations in filename order', () => {
    const b = idx('(b) re-apply the migration 20261228100200')
    const line = RUNBOOK.slice(b, RUNBOOK.indexOf('\n', b))
    const order = ['20261228100200', '20270108100600', '20270112100500', '20270116100200', '20270118150000', '20270120110000', '20270120130000', '20270122110200'].map((m) => line.indexOf(m))
    expect(order.every((i) => i >= 0)).toBe(true)
    expect([...order].sort((x, y) => x - y)).toEqual(order)
  })

  it('(d) ends with the read-only catalog check that must return true, before the app is deployed again', () => {
    const d = idx('(d) read-only catalog check')
    expect(d).toBeGreaterThan(idx('(c) ONE transaction'))
    const block = RUNBOOK.slice(d, idx('and only then deploy the app again.'))
    for (const marker of ['mcdo_lock_send_rows(', 'p_check_expected', 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)', 'public.mcdo_import_commit(uuid,uuid,integer,uuid,jsonb,jsonb,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'public.mcdo_import_revert(uuid,uuid,uuid,jsonb)', 'mcdo_store_imports_fence_trg', 'app.mcdo_store_edit', 'public.mcdo_edit_roving_store(uuid,uuid,uuid,boolean,uuid)', 'v_locked', 'SELECT p_store_id AS id', "'plpgsql'", 'r.chain_group is not distinct from v_group', "has_function_privilege('service_role'"]) {
      expect(block).toContain(marker)
    }
  })
})

// #201. Catches: a runbook that opens with `set local lock_timeout` and then runs DDL or a standalone LOCK TABLE at top level. Under `psql -f` (autocommit) SET LOCAL only
// warns, so the 5 s bound is silently absent and the statement waits for its ACCESS EXCLUSIVE lock indefinitely while the McDo pages queue behind it. Also catches a runbook with
// NO session SET at all, a SET placed after the first table-locking statement, and a RESET placed before the last one (the operator's connection keeps the 5 s limit otherwise).
const TABLE_LOCKING = /^(?:drop trigger|create (?:or replace )?(?:constraint )?trigger|alter table|drop table|lock table|update)\b/gim
function lockTimeoutProblems(sql: string): string[] {
  const code = sql.replace(/^--.*$/gm, '')
  const problems: string[] = []
  // top level = column 0 (DO blocks and function bodies indent their statements)
  // exception: a runbook that takes a top-level transaction-scoped advisory lock only works as ONE transaction (its end check reads the lock back), so SET LOCAL is right there
  const oneTransaction = /^select pg_advisory_xact_lock\(/im.test(code)
  if (!oneTransaction && /^set local lock_timeout\b/im.test(code)) problems.push('a top-level SET LOCAL lock_timeout has no effect under autocommit')
  const session = code.search(/^set lock_timeout = '5s';$/im)
  const reset = code.search(/^reset lock_timeout;$/im)
  const locking = [...code.matchAll(TABLE_LOCKING)].map((m) => m.index)
  if (!oneTransaction && locking.length > 0) {
    if (session < 0 || session > locking[0]) problems.push('the first top-level table-locking statement is not preceded by a session-level SET lock_timeout')
    if (session >= 0 && reset >= 0 && reset < locking[locking.length - 1]) problems.push('the session-level RESET lock_timeout comes before the last table-locking statement')
  }
  if (session >= 0 && reset < 0) problems.push('a session-level SET lock_timeout is never reset')
  // a DO block that takes its own lock bounds it with its own SET LOCAL, before the lock
  if (oneTransaction) return problems // its file-level SET LOCAL already bounds every lock in the one transaction
  for (const m of code.matchAll(/do \$(\w+)\$([\s\S]*?)\$\1\$/gi)) {
    const lock = m[2].search(/\block table\b/i)
    if (lock >= 0 && !/set local lock_timeout = '5s';/i.test(m[2].slice(0, lock))) problems.push('a DO block takes a lock before its own SET LOCAL lock_timeout')
  }
  return problems
}

describe('generated McDo rollback runbooks, lock_timeout (#201)', () => {
  it('the checker fails a standalone lock preceded only by set local, and accepts the session-level form and the DO-block form', () => {
    const local = "set local lock_timeout = '5s';\nlock table public.t in access exclusive mode;\n"
    expect(lockTimeoutProblems(local)).toHaveLength(2)
    const session = "set lock_timeout = '5s';\nlock table public.t in access exclusive mode;\nreset lock_timeout;\n"
    expect(lockTimeoutProblems(session)).toEqual([])
    const doBlock = "do $g$\nbegin\n  set local lock_timeout = '5s';\n  lock table public.t in access exclusive mode;\nend\n$g$;\n"
    expect(lockTimeoutProblems(doBlock)).toEqual([])
    expect(lockTimeoutProblems("set local lock_timeout = '3s';\nselect pg_advisory_xact_lock(1);\n")).toEqual([])
    expect(lockTimeoutProblems(doBlock.replace("  set local lock_timeout = '5s';\n", ''))).toHaveLength(1)
    expect(lockTimeoutProblems("set lock_timeout = '5s';\ndrop table public.t;\n")).toEqual(['a session-level SET lock_timeout is never reset'])
  })

  it('the checker fails a runbook with table-locking DDL and no SET, a SET after the first statement, and a RESET before the last', () => {
    const SET = "set lock_timeout = '5s';\n"
    const RESET = 'reset lock_timeout;\n'
    for (const ddl of ['drop trigger if exists t_trg on public.t;', 'create trigger t_trg before insert on public.t for each row execute function public.f();', 'alter table public.t add column c int;', 'drop table public.t;', 'lock table public.t in access exclusive mode;']) {
      expect(lockTimeoutProblems(`${SET}${ddl}\n${RESET}`)).toEqual([])
      expect(lockTimeoutProblems(`${ddl}\n`)).toHaveLength(1)
      expect(lockTimeoutProblems(`${ddl}\n${SET}${RESET}`)).toHaveLength(1)
      expect(lockTimeoutProblems(`${SET}${RESET}${ddl}\n`)).toHaveLength(1)
    }
    // the first of several statements decides the SET, the last decides the RESET
    expect(lockTimeoutProblems(`drop trigger if exists a on public.t;\n${SET}drop table public.t;\n${RESET}`)).toHaveLength(1)
    expect(lockTimeoutProblems(`${SET}drop trigger if exists a on public.t;\n${RESET}drop table public.t;\n`)).toHaveLength(1)
    // a top-level UPDATE waits on row locks too: it needs the SET before it even when an ALTER TABLE follows the SET
    expect(lockTimeoutProblems(`update public.t set c = 1;\n${SET}alter table public.t add column d int;\n${RESET}`)).toHaveLength(1)
    expect(lockTimeoutProblems(`${SET}update public.t set c = 1;\nalter table public.t add column d int;\n${RESET}`)).toEqual([])
    // the one-transaction runbook (a top-level advisory xact lock) keeps its SET LOCAL form
    expect(lockTimeoutProblems("set local lock_timeout = '5s';\nselect pg_advisory_xact_lock(1);\nalter table public.t add column c int;\n")).toEqual([])
  })

  it('every generated McDo rollback runbook is sound', () => {
    const dir = join(process.cwd(), 'docs/runbooks')
    const generated = readdirSync(dir).filter((f) => f.endsWith('.sql')).map((f) => [f, readFileSync(join(dir, f), 'utf8')] as const)
      .filter(([, sql]) => /GENERATED by scripts\/mcdo-form\/gen-[\w-]+\.mjs/.test(sql))
    expect(generated.length).toBe(12)
    for (const [file, sql] of generated) expect({ file, problems: lockTimeoutProblems(sql) }).toEqual({ file, problems: [] })
  })
})
