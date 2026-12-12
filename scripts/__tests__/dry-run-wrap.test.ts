// scripts/__tests__/dry-run-wrap.test.ts
import { describe, it, expect } from 'vitest'
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { wrapForDryRun, topLevelStatements } from '../rls-admin-tier/dry-run-wrap.mjs'
import { restoreSectionSql } from '../rls-admin-tier/sections.mjs'
import { templateProblems } from '../rls-admin-tier/check-unit-template.mjs'

describe('wrapForDryRun refuses top-level transaction control', () => {
  it.each([
    ['SELECT 1; COMMIT;'], ['COMMIT WORK;'], ['commit'], ['begin;\nSELECT 1;'], ['ROLLBACK AND CHAIN;'],
    ['START TRANSACTION;'], ['SAVEPOINT s1;'], ['RELEASE s1;'], ['ABORT;'], ['END;'], ["PREPARE TRANSACTION 'x';"],
    ['SELECT 1;   CoMmIt  ;'],
    // A regex-based scanner would let all of these through except the $1 one (mutation-checked 2026-10-09): '--'
    // inside a string ate the rest of the line, a '$$' inside a string or identifier opened a fake dollar body,
    // and an E-string's \' ended the string early. The $1 row pins that a parameter is never read as a tag.
    ["SELECT '--'; COMMIT;"],
    ["SELECT 'a -- b'; COMMIT;"],
    ["SELECT '$$'; COMMIT; SELECT '$$';"],
    ["PREPARE p AS SELECT $1; COMMIT; SELECT $1;"],
    ["SELECT E'it\\'s'; COMMIT; SELECT 'x';"],
    ['SELECT "a$$b"; COMMIT; SELECT "c$$d";'],
  ])('refuses %j', (sql) => expect(() => wrapForDryRun(sql, 't')).toThrow(/transaction control/))

  it.each([
    ['DO $$ BEGIN PERFORM 1; END $$;'],
    ['CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $fn$ BEGIN RETURN 1; END $fn$;'],
    ["SELECT 'COMMIT;';"],
    ['-- COMMIT;\nSELECT 1;'],
    ['/* ROLLBACK; */ SELECT 1;'],
    ["DO $unit$ BEGIN PERFORM set_config('transaction_timeout', '20s', true); END $unit$;"],
    // dollar tags with digits: the body's COMMIT is not top level
    ['CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $fn1$ BEGIN COMMIT; END $fn1$;'],
    ['DO $u_2$ BEGIN PERFORM 1; END $u_2$;\nDO $u_3$ BEGIN END $u_3$;'],
    // a semicolon inside a quoted identifier does not split, so "COMMIT" never starts a statement
    ['CREATE TABLE "x;COMMIT" (id int);'],
    ['SELECT 1 AS "a;b""c;END";'],
    // nested block comments
    ['/* outer /* inner */ COMMIT; still comment */ SELECT 1;'],
    // E-string with an escaped quote and a semicolon
    ["SELECT E'a\\';COMMIT;--';"],
  ])('accepts %j', (sql) => expect(wrapForDryRun(sql, 't')).toMatch(/DRY-RUN-OK/))

  it.each([
    ["SELECT 'open"], ['SELECT "open'], ['DO $x$ BEGIN END'], ['/* open /* nested */ still open'],
  ])('refuses unterminated input %j', (sql) => expect(() => wrapForDryRun(sql, 't')).toThrow(/unterminated/))
})

describe('topLevelStatements (quote-aware lexer)', () => {
  it('splits only at top-level semicolons', () => {
    expect(topLevelStatements(`SELECT ';'; SELECT "a;b" FROM t; DO $fn1$ BEGIN x; y; END $fn1$; -- c;\nSELECT 2`))
      .toEqual([`SELECT ''`, `SELECT "" FROM t`, `DO $$`, `SELECT 2`])
  })
  it('does not read $1 or a$b as a dollar tag', () => {
    expect(topLevelStatements('SELECT $1; SELECT a$b$c; SELECT 3')).toEqual(['SELECT $1', 'SELECT a$b$c', 'SELECT 3'])
  })
})

describe('wrapForDryRun output', () => {

  it('picks dollar tags that do not collide with the input', () => {
    const out = wrapForDryRun('DO $dryrun$ BEGIN PERFORM 1; END $dryrun$; SELECT $dryrun_body$x$dryrun_body$;', 't')
    expect(out).toMatch(/^DO \$dryrun_x\$/)
    expect(out).toMatch(/EXECUTE \$dryrun_body_x\$/)
  })
})

describe('--section / --extract-only (one restore section of the B1 restore file)', () => {
  const FILE = 'docs/runbooks/2026-10-13-rls-b1-restore.sql'
  const LABELS = ['A1', 'U6', 'U5', 'U4', 'U3', 'U2', 'U1']
  const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/rls-admin-tier/dry-run-wrap.mjs', ...args], { encoding: 'utf8' })

  it.each(LABELS)('section %s is exactly one DO block that passes the unit template (and is only that section)', (label) => {
    const r = run(`--section=${label}`, '--extract-only', FILE)
    expect(r.status).toBe(0)
    const top = topLevelStatements(r.stdout)
    expect(top).toHaveLength(1)
    expect(top[0]).toMatch(/^DO \$\$$/)
    expect(r.stdout).toContain(`rls batch restore ${label}:`)
    for (const other of LABELS.filter((l) => l !== label)) expect(r.stdout).not.toContain(`rls batch restore ${other}:`)
    expect(r.stdout).not.toMatch(/-- (BEGIN|END) RESTORE/)
    expect(templateProblems(`-- BEGIN UNIT\n${r.stdout}-- END UNIT\n`, label)).toEqual([])
  })

  it('the extract is byte-identical to the section in the file (nothing added, nothing dropped)', () => {
    const whole = readFileSync(FILE, 'utf8')
    const got = restoreSectionSql(whole, 'U5', FILE)
    expect(got.sql).toBeDefined()
    expect(whole).toContain(got.sql!.trimEnd())
    expect(run('--section=U5', '--extract-only', FILE).stdout).toBe(got.sql)
  })

  it('without --extract-only it wraps only that section and always rolls back', () => {
    const r = run('--section=U1', FILE)
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/^DO \$dryrun\$/)
    expect(r.stdout).toContain('rls batch restore U1:')
    expect(r.stdout).not.toContain('rls batch restore U2:')
    expect(r.stdout).toContain("RAISE EXCEPTION 'DRY-RUN-OK:")
    expect(r.stdout).toContain('2026-10-13-rls-b1-restore.sql section U1')
  })

  it('an unknown label exits 2 and lists the labels', () => {
    const r = run('--section=ZZ', FILE)
    expect(r.status).toBe(2)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('no "-- BEGIN RESTORE ZZ" section')
    expect(r.stderr).toContain('restore sections in this file: A1, U6, U5, U4, U3, U2, U1')
  })

  // Marker problems are checked before the label lookup: a file whose markers cannot be read has no
  // trustworthy label list, so 'unknown label' (exit 2) must not mask it (exit 1).
  it.each([
    ['a marker problem and an absent label', 'ZZ'],
    ['a marker problem and a label that is present', 'A'],
  ])('%s exit 1, not 2', (_name, want) => {
    const dir = mkdtempSync(join(tmpdir(), 'dry-run-wrap-'))
    const file = join(dir, 'bad-restore.sql')
    writeFileSync(file, '-- BEGIN RESTORE A\nSELECT 1;\n-- END RESTORE B\n')
    const r = run(`--section=${want}`, file)
    expect(r.status).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toMatch(/closes/)
  })

  it('usage errors exit 2: --extract-only without --section, a bare --section, no file', () => {
    expect(run('--extract-only', FILE).status).toBe(2)
    expect(run('--section', FILE).status).toBe(2)
    expect(run('--section=U1').status).toBe(2)
  })

  it('without --section the whole file is still wrapped (unchanged behaviour)', () => {
    const r = run(FILE)
    expect(r.status).toBe(0)
    for (const l of LABELS) expect(r.stdout).toContain(`rls batch restore ${l}:`)
  })

  it('refuses a marker problem in the file rather than guess a section', () => {
    const bad = restoreSectionSql('-- BEGIN RESTORE A\nSELECT 1;\n-- END RESTORE B\n', 'A', 'f.sql')
    expect(bad.error).toMatch(/closes/)
    expect(bad.sql).toBeUndefined()
    expect(restoreSectionSql('-- BEGIN RESTORE A\nSELECT 1;\n-- END RESTORE A\n-- BEGIN RESTORE A\nSELECT 2;\n-- END RESTORE A\n', 'A').error).toMatch(/2 /)
  })
})
