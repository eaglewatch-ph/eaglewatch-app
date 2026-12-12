// scripts/__tests__/check-unit-template.test.ts
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { templateProblems } from '../rls-admin-tier/check-unit-template.mjs'

const CAPS = `  PERFORM set_config('lock_timeout', '2s', true);\n  PERFORM set_config('transaction_timeout', '20s', true);\n`
type UnitOpts = { head?: string; declare?: string; caps?: string }
const unit = (body: string, { head = '', declare = '', caps = CAPS }: UnitOpts = {}) =>
  `-- header\n-- BEGIN UNIT\n${head}DO $unit$\n${declare}BEGIN\n${caps}${body}\nEND $unit$;\n-- END UNIT\n`

const MIGRATIONS = [
  'supabase/migrations/20261012200100_profiles_elevated_implies_admin.sql',
  'supabase/migrations/20261012200200_profiles_elevated_implies_admin_validate.sql',
]
const B1_MIGRATIONS = [
  'supabase/migrations/20261013090000_rls_b1_u1_employee_records.sql',
  'supabase/migrations/20261013090100_rls_b1_u2_employee_reviews.sql',
  'supabase/migrations/20261013090200_rls_b1_u3_discipline.sql',
  'supabase/migrations/20261013090300_rls_b1_u4_requests_profiles.sql',
  'supabase/migrations/20261013090400_rls_b1_u5_audits_backfills.sql',
  'supabase/migrations/20261013090500_rls_b1_u6_employees.sql',
  'supabase/migrations/20261013090600_rls_b1_a1_active_user.sql',
]
const B1_RESTORE = 'docs/runbooks/2026-10-13-rls-b1-restore.sql'
const B2_MIGRATIONS = [
  'supabase/migrations/20261030090000_rls_b2_u1_clients_master.sql',
  'supabase/migrations/20261030090100_rls_b2_u2_detachment_config.sql',
  'supabase/migrations/20261030090200_rls_b2_u3_shifts_rosters.sql',
  'supabase/migrations/20261030090300_rls_b2_u4_movements_requests.sql',
  'supabase/migrations/20261030090400_rls_b2_u5_ddo_idof_imports.sql',
  'supabase/migrations/20261030090500_rls_b2_u6_detachment_supervisors.sql',
  'supabase/migrations/20261030090600_rls_b2_u7_detachments.sql',
  'supabase/migrations/20261030090700_rls_b2_a2_active_user.sql',
]
const B2_RESTORE = 'docs/runbooks/2026-10-29-rls-b2-restore.sql'
const RESTORE = 'docs/runbooks/2026-10-09-rls-admin-tier-pr1-restore.sql'
const CHECKER = 'scripts/rls-admin-tier/check-unit-template.mjs'

describe('templateProblems', () => {
  it('passes a T1 unit (with DECLARE and comments)', () => {
    expect(templateProblems(unit(`  -- the work\n  RAISE NOTICE 'nothing destructive here';`, { declare: 'DECLARE\n  x int;\n' }))).toEqual([])
  })
  it.each([
    ['a missing cap', unit('  PERFORM 1;', { caps: "  PERFORM set_config('lock_timeout', '2s', true);\n" }), /must open with/],
    ['caps in the wrong order', unit('  PERFORM 1;', { caps: "  PERFORM set_config('transaction_timeout', '20s', true);\n  PERFORM set_config('lock_timeout', '2s', true);\n" }), /must open with/],
    ['a second top-level statement', unit('  PERFORM 1;', { head: 'SELECT 1;\n' }), /exactly one top-level DO/],
    ['a top-level session cap', unit('  PERFORM 1;', { head: "SET transaction_timeout = '20s';\n" }), /exactly one top-level DO/],
    ['a top-level DROP outside the unit', 'DROP POLICY IF EXISTS p ON public.t;\n' + unit('  PERFORM 1;'), /top-level "DROP POLICY IF/],
    ['a top-level DELETE outside the unit', unit('  PERFORM 1;') + 'DELETE FROM public.t;\n', /top-level "DELETE FROM/],
    ['no unit markers', 'DO $$ BEGIN END $$;', /no "-- BEGIN UNIT"/],
  ])('flags %s', (_n, sql, re) => expect(templateProblems(sql).join('\n')).toMatch(re))
  it('allows DROP inside the DO block and the words in comments and strings (measured: P6a, P6e)', () => {
    expect(templateProblems(unit("  -- drop, delete\n  DROP POLICY IF EXISTS p ON public.t;\n  ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS c;\n  RAISE NOTICE 'delete nothing';"))).toEqual([])
  })
  it('reads RESTORE sections too', () => {
    const r = `-- BEGIN RESTORE B\nDO $restore_b$\nBEGIN\n${CAPS}  PERFORM 1;\nEND $restore_b$;\n-- END RESTORE B\n`
    expect(templateProblems(r)).toEqual([])
  })
  it('only= checks just the named section (a restore file\'s §(a) is no-lock function DDL)', () => {
    const f = `-- BEGIN RESTORE A\nCREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;\n-- END RESTORE A\n-- BEGIN RESTORE B\nDO $r$\nBEGIN\n${CAPS}  ALTER TABLE t DROP CONSTRAINT IF EXISTS c;\nEND $r$;\n-- END RESTORE B\n`
    expect(templateProblems(f, 'r', 'RESTORE B')).toEqual([])
    expect(templateProblems(f, 'r').join('\n')).toMatch(/RESTORE A.*exactly one top-level DO/)
  })

  describe('statements outside the markers (I2)', () => {
    it.each([
      ['a session SET before the unit', "SET lock_timeout = 0;\n" + unit('  PERFORM 1;')],
      ['an ALTER TABLE after the unit', unit('  PERFORM 1;') + 'ALTER TABLE public.t ADD COLUMN c int;\n'],
      ['a CREATE INDEX before the unit', 'CREATE INDEX i ON public.t (c);\n' + unit('  PERFORM 1;')],
      ['a WITH … DELETE after the unit', unit('  PERFORM 1;') + 'WITH d AS (DELETE FROM public.t RETURNING 1) SELECT count(*) FROM d;\n'],
      ['a top-level ALTER TABLE … DROP COLUMN', unit('  PERFORM 1;') + 'ALTER TABLE public.t DROP COLUMN c;\n'],
    ])('flags %s', (_n, sql) => expect(templateProblems(sql).join('\n')).toMatch(/top-level statement outside the unit DO blocks/))
    it('flags a DO block outside the markers', () => {
      expect(templateProblems(unit('  PERFORM 1;') + 'DO $x$ BEGIN PERFORM 1; END $x$;\n').join('\n')).toMatch(/2 top-level DO block\(s\) but 1 marked section/)
    })
    it('does not flag them under only= (restore §(a) is top-level DDL by design)', () => {
      const f = 'CREATE INDEX i ON public.t (c);\n' + `-- BEGIN RESTORE B\nDO $r$\nBEGIN\n${CAPS}  PERFORM 1;\nEND $r$;\n-- END RESTORE B\n`
      expect(templateProblems(f, 'r', 'RESTORE B')).toEqual([])
    })
  })

  describe('markers (I2)', () => {
    const ok = unit('  PERFORM 1;')
    it('flags a second BEGIN with no END', () => {
      expect(templateProblems(ok + '-- BEGIN UNIT\nDO $y$ BEGIN END $y$;\n').join('\n')).toMatch(/never closed/)
    })
    it('flags a BEGIN closed by an END of another name', () => {
      const sql = `-- BEGIN UNIT\nDO $u$\nBEGIN\n${CAPS}END $u$;\n-- END RESTORE B\n`
      expect(templateProblems(sql).join('\n')).toMatch(/"-- END RESTORE B" closes "-- BEGIN UNIT"/)
    })
    it('flags an END with no BEGIN', () => {
      expect(templateProblems(ok + '-- END UNIT\n').join('\n')).toMatch(/with no matching BEGIN/)
    })
    it('flags a BEGIN inside an open section', () => {
      expect(templateProblems('-- BEGIN UNIT\n-- BEGIN UNIT\n-- END UNIT\n').join('\n')).toMatch(/still open/)
    })
    it('flags a marker with trailing text', () => {
      expect(templateProblems(ok.replace('-- END UNIT', '-- END UNIT (b)')).join('\n')).toMatch(/malformed unit marker/)
    })
  })

  describe('caps cannot be lifted later, errors cannot be swallowed (M1)', () => {
    it.each([
      ['a later lock_timeout set_config', "  PERFORM set_config('lock_timeout', '0', true);"],
      ['a later transaction_timeout set_config', "  PERFORM set_config('transaction_timeout', '0', true);"],
      ['a SET LOCAL lock_timeout', '  SET LOCAL lock_timeout = 0;'],
      ['a SET transaction_timeout', "  SET transaction_timeout TO '0';"],
    ])('flags %s', (_n, body) => expect(templateProblems(unit(body)).join('\n')).toMatch(/set again after the opening caps/))
    it('flags an EXCEPTION WHEN handler', () => {
      const sql = unit('  BEGIN\n    PERFORM 1;\n  EXCEPTION WHEN others THEN NULL;\n  END;')
      expect(templateProblems(sql).join('\n')).toMatch(/EXCEPTION WHEN handler/)
    })
    it('does not flag the words in comments or a RAISE EXCEPTION', () => {
      expect(templateProblems(unit("  -- set_config('lock_timeout', '0', true); EXCEPTION WHEN x\n  RAISE EXCEPTION 'no';"))).toEqual([])
    })
  })

  describe('body extraction (I5)', () => {
    it('ignores a "-- DO $x$" comment ahead of the real DO block', () => {
      const sql = `-- BEGIN UNIT\n-- the DO $fake$ block below\nDO $unit$\nBEGIN\n${CAPS}  PERFORM 1;\nEND $unit$;\n-- END UNIT\n`
      expect(templateProblems(sql)).toEqual([])
    })
    it('reports (does not throw) a stray END marker inside the DO body', () => {
      const sql = `-- BEGIN UNIT\nDO $unit$\nBEGIN\n${CAPS}-- END UNIT\n  PERFORM 1;\nEND $unit$;\n-- END UNIT\n`
      let problems: string[] = []
      expect(() => { problems = templateProblems(sql) }).not.toThrow()
      expect(problems.join('\n')).toMatch(/cannot read the section as SQL/)
    })
    it('reports (does not throw) an unterminated quote in the file', () => {
      expect(() => templateProblems("SELECT 'oops;\n")).not.toThrow()
    })
  })
})

describe('the real migrations it gates (I3)', () => {
  it.each(MIGRATIONS)('%s passes', (f) => {
    expect(templateProblems(readFileSync(f, 'utf8'), f)).toEqual([])
  })
  it('the PR 1 restore file passes for its RESTORE B section (RESTORE A takes no table lock)', () => {
    const f = RESTORE
    expect(templateProblems(readFileSync(f, 'utf8'), f, 'RESTORE B')).toEqual([])
  })
})

describe('the B1 generated migrations and restore file (every section is T1)', () => {
  it.each(B1_MIGRATIONS)('%s passes', (f) => {
    expect(templateProblems(readFileSync(f, 'utf8'), f)).toEqual([])
  })
  it('the B1 restore file passes whole (no --only: every restore section is T1)', () => {
    expect(templateProblems(readFileSync(B1_RESTORE, 'utf8'), B1_RESTORE)).toEqual([])
  })
})

describe('the B2 generated migrations and restore file (every section is T1)', () => {
  it.each(B2_MIGRATIONS)('%s passes', (f) => {
    expect(templateProblems(readFileSync(f, 'utf8'), f)).toEqual([])
  })
  it('the B2 restore file passes whole (no --only: every restore section is T1)', () => {
    expect(templateProblems(readFileSync(B2_RESTORE, 'utf8'), B2_RESTORE)).toEqual([])
  })
})

describe('the CLI', () => {
  const run = (...args: string[]) => spawnSync('node', [CHECKER, ...args], { encoding: 'utf8' })
  const tmp = mkdtempSync(join(tmpdir(), 'unit-template-'))
  it('exits 0 on the real migrations', () => {
    const r = run(...MIGRATIONS)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('unit-template: OK (2 files)')
  })
  it('exits 1 with a FAIL line (not a stack) on a bad file', () => {
    const f = join(tmp, 'bad.sql')
    writeFileSync(f, "SET lock_timeout = 0;\n-- BEGIN UNIT\nDO $u$\nBEGIN\n-- END UNIT\n")
    const r = run(f)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('unit-template: FAIL')
    expect(r.stderr).not.toMatch(/\n\s+at /)
  })
  it('exits 2 with a message, not a stack, on a missing file', () => {
    const r = run(join(tmp, 'missing.sql'))
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('cannot read')
    expect(r.stderr).not.toMatch(/\n\s+at /)
  })
  it('exits 2 with usage when given no file', () => {
    expect(run().status).toBe(2)
  })
})
