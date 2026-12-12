import { describe, it, expect } from 'vitest'
import { describeCheckOutcome, shouldCheckE2eCiStack } from '../lib/e2e-ci-stack-check.mjs'

const url = 'http://127.0.0.1:55321'

describe('shouldCheckE2eCiStack', () => {
  it('checks a local run against the e2e-ci port', () => {
    expect(shouldCheckE2eCiStack({ env: {}, supabaseUrl: url })).toBe(true)
    expect(shouldCheckE2eCiStack({ env: {}, supabaseUrl: 'http://localhost:55321' })).toBe(true)
  })
  it('skips in CI', () => {
    expect(shouldCheckE2eCiStack({ env: { CI: 'true' }, supabaseUrl: url })).toBe(false)
  })
  it('skips with the opt-out', () => {
    expect(shouldCheckE2eCiStack({ env: { E2E_SKIP_STACK_CHECK: '1' }, supabaseUrl: url })).toBe(false)
  })
  it('skips other stacks, missing or malformed URLs', () => {
    expect(shouldCheckE2eCiStack({ env: {}, supabaseUrl: 'http://127.0.0.1:54321' })).toBe(false)
    expect(shouldCheckE2eCiStack({ env: {}, supabaseUrl: 'https://abc.supabase.co' })).toBe(false)
    expect(shouldCheckE2eCiStack({ env: {}, supabaseUrl: undefined })).toBe(false)
    expect(shouldCheckE2eCiStack({ env: {}, supabaseUrl: 'not a url' })).toBe(false)
  })
})

describe('describeCheckOutcome', () => {
  it('says nothing when up to date', () => {
    expect(describeCheckOutcome({ status: 0, stdout: 'e2e-ci: up to date with main (3 migrations)\n' })).toBeNull()
  })
  it('warns on exit 10 with after-the-run advice naming the one command', () => {
    const line = 'e2e-ci is 3 migration(s) behind main — run: npm run db:e2e-ci:catch-up -- --if-behind'
    expect(describeCheckOutcome({ status: 10, stdout: `${line}\n` })).toEqual({
      level: 'warn',
      text: '[e2e] WARNING: e2e-ci is 3 migration(s) behind main — after this run, bring it up to date with: npm run db:e2e-ci:catch-up -- --if-behind (it refuses while anyone uses the stack)',
    })
  })
  it('gives the same advice for the older plain "run:" hint and keeps a branch-only part', () => {
    const r = describeCheckOutcome({ status: 10, stdout: 'e2e-ci is 2 migration(s) behind main — run: npm run db:e2e-ci:catch-up; this branch has 1 migration(s) the stack lacks\n' })
    expect(r?.text).toBe(
      '[e2e] WARNING: e2e-ci is 2 migration(s) behind main — after this run, bring it up to date with: npm run db:e2e-ci:catch-up -- --if-behind (it refuses while anyone uses the stack); this branch has 1 migration(s) the stack lacks',
    )
  })
  it('shows a branch-only line as written (catch-up has nothing to apply for it)', () => {
    expect(describeCheckOutcome({ status: 10, stdout: 'e2e-ci: this branch has 1 migration(s) the stack lacks\n' })).toEqual({
      level: 'warn',
      text: '[e2e] WARNING: e2e-ci: this branch has 1 migration(s) the stack lacks',
    })
  })
  it('falls back to the advice when exit 10 printed nothing', () => {
    expect(describeCheckOutcome({ status: 10, stdout: '' })?.text).toContain('after this run, bring it up to date with: npm run db:e2e-ci:catch-up -- --if-behind')
  })
  it('reports exit 2 with its reason, as a one-line note', () => {
    expect(describeCheckOutcome({ status: 2, stdout: 'e2e-ci: cannot tell if it is behind main (stack down)\n' })).toEqual({
      level: 'info',
      text: '[e2e] could not check e2e-ci freshness: e2e-ci: cannot tell if it is behind main (stack down)',
    })
  })
  it('reports a timeout and a spawn error', () => {
    const timeout = describeCheckOutcome({ status: null, error: Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT' }) })
    expect(timeout?.text).toBe('[e2e] could not check e2e-ci freshness: timed out after 20s')
    const spawn = describeCheckOutcome({ status: null, error: Object.assign(new Error('spawnSync node ENOENT'), { code: 'ENOENT' }) })
    expect(spawn?.text).toContain('could not check e2e-ci freshness: spawnSync node ENOENT')
  })
  it('reports a killed or unexpected exit', () => {
    expect(describeCheckOutcome({ status: null, signal: 'SIGKILL', stdout: '' })?.text).toContain('killed (SIGKILL)')
    expect(describeCheckOutcome({ status: 1, stdout: '' })?.text).toBe('[e2e] could not check e2e-ci freshness: check exited 1')
  })
})
