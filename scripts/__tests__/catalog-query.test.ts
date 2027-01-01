import { describe, it, expect, vi } from 'vitest'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { inspect } from 'node:util'
import { extractDelimited, connectionFromArgv, pickDockerContainer, checkDockerContainer, assertDockerForWrites, beginStatement, queryJson, runScript, JSON_START, JSON_END } from '../lib/catalog-query.mjs'

describe('extractDelimited', () => {
  it('reads a multi-line json_agg payload surrounded by setup output', () => {
    const stdout = `\n{"sub":"x"}\nSET\n${JSON_START}\n[{"a":1},\n {"a":2},\n {"a":3}]\n${JSON_END}\n`
    expect(JSON.parse(extractDelimited(stdout))).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }])
  })
  it('fails loudly when the markers are missing', () => {
    expect(() => extractDelimited('[{"a":1}]')).toThrow(/no delimited result/)
  })
})

describe('connectionFromArgv', () => {
  it('lets an explicit --docker=<name> after the npm script\'s bare --docker win', () => {
    expect(connectionFromArgv(['--write', '--docker', '--docker=supabase_db_rls-admin-tier'])).toEqual({ kind: 'docker', target: 'supabase_db_rls-admin-tier' })
  })
  it('refuses an EXPLICIT --docker=supabase_db_e2e-ci outside GitHub Actions (exit 2), same as the bare form', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`) }) as never)
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() => connectionFromArgv(['--docker=supabase_db_e2e-ci'], {})).toThrow('exit 2')
      expect(err).toHaveBeenCalledWith(expect.stringMatching(/refusing the shared e2e-ci stack/))
      // npm's bare --docker followed by the explicit shared name is the same refusal
      expect(() => connectionFromArgv(['--docker', '--docker=supabase_db_e2e-ci'], {})).toThrow('exit 2')
    } finally {
      exit.mockRestore()
      err.mockRestore()
    }
  })
  it('allows the explicit shared name in GitHub Actions', () => {
    expect(connectionFromArgv(['--docker=supabase_db_e2e-ci'], { GITHUB_ACTIONS: 'true' })).toEqual({ kind: 'docker', target: 'supabase_db_e2e-ci' })
  })
  it('reads --from-json', () => {
    expect(connectionFromArgv(['--check', '--from-json=/tmp/x.json'])).toEqual({ kind: 'json', target: '/tmp/x.json' })
  })
})

describe('checkDockerContainer', () => {
  it('is the one rule both paths share', () => {
    expect(checkDockerContainer('supabase_db_e2e-ci', {}).error).toMatch(/refusing the shared e2e-ci stack/)
    expect(checkDockerContainer('supabase_db_e2e-ci', { GITHUB_ACTIONS: 'true' })).toEqual({ name: 'supabase_db_e2e-ci' })
    expect(checkDockerContainer('supabase_db_mine', {})).toEqual({ name: 'supabase_db_mine' })
  })
})

describe('pickDockerContainer', () => {
  it('refuses the shared e2e-ci stack outside GitHub Actions', () => {
    expect(pickDockerContainer(['supabase_db_e2e-ci'], {}).error).toMatch(/refusing the shared e2e-ci stack/)
  })
  it('allows the e2e-ci stack in GitHub Actions', () => {
    expect(pickDockerContainer(['supabase_db_e2e-ci'], { GITHUB_ACTIONS: 'true' })).toEqual({ name: 'supabase_db_e2e-ci' })
  })
  it('accepts a single private stack and refuses zero or several', () => {
    expect(pickDockerContainer(['supabase_db_rls-admin-tier'], {})).toEqual({ name: 'supabase_db_rls-admin-tier' })
    expect(pickDockerContainer([], {}).error).toMatch(/found 0/)
    expect(pickDockerContainer(['supabase_db_a', 'supabase_db_b'], {}).error).toMatch(/found 2/)
  })
})

describe('write boundary on non-docker connections', () => {
  const url = { kind: 'url', target: 'postgres://never-connected' }
  it('assertDockerForWrites refuses everything but docker', () => {
    expect(() => assertDockerForWrites(url, 'x')).toThrow(/refused on a url connection/)
    expect(() => assertDockerForWrites({ kind: 'json', target: 'f' }, 'x')).toThrow(/refused/)
    expect(() => assertDockerForWrites({ kind: 'docker', target: 'c' }, 'x')).not.toThrow()
  })
  it('queryJson with a setup and runScript with write throw before any connection is made', () => {
    expect(() => queryJson(url, 'select 1', { setup: 'DROP TABLE x;' })).toThrow(/refused on a url connection/)
    expect(() => runScript(url, 'select 1', { write: true })).toThrow(/refused on a url connection/)
  })
  it('reads open READ ONLY unless a docker replay runs a setup', () => {
    expect(beginStatement(url)).toBe('BEGIN READ ONLY;')
    expect(beginStatement({ kind: 'docker', target: 'c' })).toBe('BEGIN READ ONLY;')
    expect(beginStatement({ kind: 'docker', target: 'c' }, 'CREATE POLICY …')).toBe('BEGIN;')
  })
  it('a url (prod) connection can never open a writable transaction, whatever the setup (M9)', () => {
    expect(beginStatement(url, '')).toBe('BEGIN READ ONLY;')
    expect(beginStatement(url, '   \n')).toBe('BEGIN READ ONLY;')
    expect(beginStatement(url, 'CREATE POLICY …')).toBe('BEGIN READ ONLY;')
    expect(beginStatement({ kind: 'json', target: 'f' }, 'CREATE POLICY …')).toBe('BEGIN READ ONLY;')
    // and a docker replay with an empty / blank setup stays read-only too
    expect(beginStatement({ kind: 'docker', target: 'c' }, '  \n')).toBe('BEGIN READ ONLY;')
  })
})

// A failed read reports the exit code and the server's own words, never the command line it ran.
describe('a failing read on a url connection reports the exit code and the server text only', () => {
  const target = 'postgresql://checker:not-a-real-secret@db.invalid:5432/postgres'
  /** Runs runScript against a stand-in `psql` (a shell script first on PATH) and returns everything a log would print. */
  const failWith = (body: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'fake-psql-'))
    writeFileSync(join(dir, 'psql'), `#!/bin/sh\ncat >/dev/null\n${body}\n`)
    chmodSync(join(dir, 'psql'), 0o755)
    const saved = process.env.PATH
    process.env.PATH = `${dir}${delimiter}${saved}`
    try {
      runScript({ kind: 'url', target }, 'select 1')
    } catch (e) {
      return inspect(e, { depth: 5 })
    } finally {
      process.env.PATH = saved
    }
    throw new Error('the stand-in psql did not fail')
  }

  it('a silent failure (killed, out of memory) names the exit code only', () => {
    const shown = failWith('exit 1')
    expect(shown).toContain('psql failed (exit 1)')
    expect(shown).not.toContain('not-a-real-secret')
  })
  it('a connection failure keeps the server FATAL line and drops what psql quoted from the string', () => {
    const shown = failWith(`echo "psql: error: invalid token in $1" >&2\necho "FATAL:  password authentication failed" >&2\nexit 2`)
    expect(shown).toContain('FATAL:  password authentication failed')
    expect(shown).not.toContain('not-a-real-secret')
  })
  it('a failed script keeps the server error text', () => {
    expect(failWith(`echo "psql:<stdin>:2: ERROR:  permission denied for table people" >&2\nexit 3`)).toContain('permission denied for table people')
  })
})
