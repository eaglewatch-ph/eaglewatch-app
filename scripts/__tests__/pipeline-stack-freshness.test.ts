import { describe, expect, it } from 'vitest'
import { shouldCheckStackFreshness, stackFreshnessMessage, stackFreshnessWarnings } from '../lib/pipeline-stack-freshness.mjs'

const db = { name: 'db', lockGroup: 'db' }
const grants = { name: 'db-grants', lockGroup: 'db' }
const e2e = { name: 'e2e', lockGroup: 'db' }
const unit = { name: 'unit' }

describe('shouldCheckStackFreshness', () => {
  it('checks a partial run that uses the stack but leaves out the db step', () => {
    expect(shouldCheckStackFreshness({ mode: 'partial', selected: [grants] })).toBe(true)
    expect(shouldCheckStackFreshness({ mode: 'partial', selected: [unit, e2e] })).toBe(true)
  })
  it('does not check when db is selected (it resets right before), or no step needs the stack', () => {
    expect(shouldCheckStackFreshness({ mode: 'partial', selected: [db, grants] })).toBe(false)
    expect(shouldCheckStackFreshness({ mode: 'partial', selected: [unit] })).toBe(false)
    expect(shouldCheckStackFreshness({ mode: 'partial', selected: [] })).toBe(false)
  })
  it('never checks a full or quick run', () => {
    expect(shouldCheckStackFreshness({ mode: 'full', selected: [grants] })).toBe(false)
    expect(shouldCheckStackFreshness({ mode: 'quick', selected: [grants] })).toBe(false)
  })
})

describe('stackFreshnessMessage', () => {
  const opts = { project: 'eaglewatch-pipeline', selected: [unit, grants, e2e] }
  it('is null when the stack matches this checkout', () => {
    expect(stackFreshnessMessage({ pending: [], dbOnly: [] }, opts)).toBeNull()
  })
  it('names both counts and the re-run command', () => {
    expect(stackFreshnessMessage({ pending: ['1', '2'], dbOnly: ['3'] }, opts)).toBe(
      "the dedicated eaglewatch-pipeline database does not match this checkout (2 of this branch's migrations missing, 1 from another checkout): this --only run skipped the db step's reset, so its result may not reflect this branch — re-run with --only db,db-grants,e2e",
    )
  })
  it('names only the pending count', () => {
    const m = stackFreshnessMessage({ pending: ['1'], dbOnly: [] }, opts)
    expect(m).toContain("(1 of this branch's migrations missing)")
    expect(m).not.toContain('another checkout')
  })
  it('names only the dbOnly count', () => {
    const m = stackFreshnessMessage({ pending: [], dbOnly: ['3', '4'] }, opts)
    expect(m).toContain('(2 from another checkout)')
    expect(m).not.toContain('missing')
  })
})

describe('stackFreshnessWarnings', () => {
  const base = { cwd: '/repo', project: 'eaglewatch-pipeline', selected: [grants] }
  const list = (migrations: unknown[]) => `Connecting to local database...\n${JSON.stringify({ migrations })}\n`
  const runOk = (stdout: string) => (cmd: string) => { seen.push(cmd); return { code: 0, stdout, stderr: '' } }
  const seen: string[] = []

  it('is empty when every migration is applied on both sides', () => {
    expect(stackFreshnessWarnings({ ...base, run: runOk(list([{ local: '20260101000000', remote: '20260101000000' }])) })).toEqual([])
  })
  it('warns once with the counts when the ledgers differ, reading the .verify workdir', () => {
    const w = stackFreshnessWarnings({ ...base, run: runOk(list([
      { local: '20260101000000', remote: '20260101000000' },
      { local: '20260102000000' },
      { remote: '20260103000000' },
    ])) })
    expect(w).toHaveLength(1)
    expect(w[0]).toContain("1 of this branch's migrations missing, 1 from another checkout")
    expect(seen.at(-1)).toBe("supabase migration list --local --workdir '/repo/.verify/supabase-workdir' --output-format json")
  })
  it('turns an unparsable answer into a could-not-check warning', () => {
    const w = stackFreshnessWarnings({ ...base, run: runOk('no json here') })
    expect(w).toHaveLength(1)
    expect(w[0]).toMatch(/^could not check whether the dedicated eaglewatch-pipeline database matches this checkout \(migration list: no JSON/)
  })
  it('turns a CLI failure or a throwing runner into a could-not-check warning', () => {
    const failed = stackFreshnessWarnings({ ...base, run: () => ({ code: 1, stdout: '', stderr: 'boom\nthe stack is down' }) })
    expect(failed[0]).toMatch(/could not check .*failed: the stack is down/)
    const threw = stackFreshnessWarnings({ ...base, run: () => { throw new Error('spawn ENOENT') } })
    expect(threw[0]).toMatch(/could not check .*spawn ENOENT/)
  })
})
