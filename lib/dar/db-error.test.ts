import { describe, it, expect, vi } from 'vitest'
import { darWriteErrorMessage, withDeadlockRetry } from './db-error'

describe('darWriteErrorMessage — EWT03 (the office already moved this guard-day)', () => {
  // FAILS IF a DETAIL the database did not shape as expected leaks to the supervisor or leaves them with the generic "try again".
  it('an unreadable DETAIL still gives the office-decided sentence, never raw text', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const msg = darWriteErrorMessage({ code: 'EWT03', message: 'dar_claim_decided: raw', details: 'not json' }, 'test')
    expect(msg).toBe('The office decided a guard on this report counts at another site on this date. Take the guard off this report or call the office.')
    expect(msg).not.toMatch(/dar_claim_decided|raw|not json/)
  })
})

describe('darWriteErrorMessage — EWT04 / EWT05 (the move of a guard from another site)', () => {
  const ewt04 = { code: 'EWT04', message: 'raw', details: JSON.stringify({ guard_name: 'Tizuse Sefose', closed_site_name: 'Site A', work_date: '2026-12-01', clash_id: 'c1' }) }
  // FAILS IF a supervisor is told to press a button they do not have, or an admin is told to "call the office" instead of where Allow the move is.
  it('EWT04 names the closed site; the supervisor is told to call the office, the admin where to allow it', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const sup = darWriteErrorMessage(ewt04, 'test')
    expect(sup).toContain("Site A's payroll for that day is closed")
    expect(sup).toContain('Take Tizuse Sefose off to submit the rest, or call the office.')
    const adm = darWriteErrorMessage(ewt04, 'test', { isAdmin: true })
    expect(adm).toContain("Site A's payroll for December 1, 2026 is closed. Press Allow the move on Guards on two reports (DAR dashboard), then submit again.")
  })
  // FAILS IF the supervisor is not told which time is missing.
  it('EWT05 asks for the time the database named', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const e = (needs: string) => ({ code: 'EWT05', message: 'raw', details: JSON.stringify({ guard_name: 'Tizuse Sefose', holder_site_name: 'Site A', work_date: '2026-12-01', needs }) })
    expect(darWriteErrorMessage(e('time_in'), 'test')).toBe("Tizuse Sefose moves to this site from Site A only with their times. Enter Tizuse Sefose's time in, or take them off to submit the rest.")
    expect(darWriteErrorMessage(e('time_out'), 'test')).toContain("Enter Tizuse Sefose's time out")
  })
  // FAILS IF the guard's and the site's names (the DETAIL) land in the server log: only the code and the context may.
  it('EWT03/04/05 log the code and the context, never the details', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    spy.mockClear()
    for (const code of ['EWT03', 'EWT04', 'EWT05']) darWriteErrorMessage({ code, message: 'm', details: '{"guard_name":"Secret Name"}' }, 'ctx')
    expect(spy.mock.calls.map(c => JSON.stringify(c))).toEqual([
      JSON.stringify(['[dar-write] claim refusal', { context: 'ctx', code: 'EWT03' }]),
      JSON.stringify(['[dar-write] claim refusal', { context: 'ctx', code: 'EWT04' }]),
      JSON.stringify(['[dar-write] claim refusal', { context: 'ctx', code: 'EWT05' }]),
    ])
  })
})

describe('withDeadlockRetry', () => {
  // FAILS IF a save that met the move's NOWAIT lock (55P03) is shown an error although one repeat succeeds.
  it('retries a 55P03 once, and a second failure is returned as is', async () => {
    const busy = { error: { code: '55P03' } }
    const run = vi.fn().mockResolvedValueOnce(busy).mockResolvedValueOnce({ error: null })
    expect(await withDeadlockRetry(run)).toEqual({ error: null })
    const twice = vi.fn().mockResolvedValue(busy)
    expect(await withDeadlockRetry(twice)).toBe(busy)
    expect(twice).toHaveBeenCalledTimes(2)
  })

  // FAILS IF a save that lost a deadlock twice in a row is shown "deadlock detected" although the third try would win
  // (the one-repeat policy on main gives up after two tries).
  it('retries a 40P01 up to 3 tries in all, then succeeds', async () => {
    vi.useFakeTimers()
    try {
      const dead = { error: { code: '40P01', message: 'deadlock detected' } }
      const run = vi.fn().mockResolvedValueOnce(dead).mockResolvedValueOnce(dead).mockResolvedValueOnce({ error: null })
      const p = withDeadlockRetry(run, 'test-site')
      await vi.advanceTimersByTimeAsync(1000)
      expect(await p).toEqual({ error: null })
      expect(run).toHaveBeenCalledTimes(3)
    } finally { vi.useRealTimers() }
  })

  // FAILS IF the helper hides the real error on give-up (the caller maps the ORIGINAL 40P01 to the try-again copy) or keeps
  // retrying past 3 tries.
  it('gives up after 3 tries and returns the original error object', async () => {
    vi.useFakeTimers()
    try {
      const dead = { error: { code: '40P01', message: 'deadlock detected' } }
      const run = vi.fn().mockResolvedValue(dead)
      const p = withDeadlockRetry(run, 'test-site')
      await vi.advanceTimersByTimeAsync(1000)
      expect(await p).toBe(dead)
      expect(run).toHaveBeenCalledTimes(3)
    } finally { vi.useRealTimers() }
  })

  // FAILS IF a unique violation, a permission refusal or a constraint error is repeated (a repeat could double-write or hide the refusal).
  it('never repeats any other error code', async () => {
    for (const code of ['23505', '42501', '40001', '57014', '23514']) {
      const err = { error: { code } }
      const run = vi.fn().mockResolvedValue(err)
      expect(await withDeadlockRetry(run)).toBe(err)
      expect(run).toHaveBeenCalledTimes(1)
    }
  })

  // FAILS IF a caller that already maps 55P03 itself gets it repeated behind its back (deadlockOnly).
  it('deadlockOnly leaves a 55P03 alone', async () => {
    const busy = { error: { code: '55P03' } }
    const run = vi.fn().mockResolvedValue(busy)
    expect(await withDeadlockRetry(run, { label: 'x', deadlockOnly: true })).toBe(busy)
    expect(run).toHaveBeenCalledTimes(1)
  })

  // FAILS IF the collision counter is silent: one line per retry and one on give-up, each with the call-site label and attempt.
  it('logs one dtr_deadlock_retry line per retry and per give-up', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const run = vi.fn().mockResolvedValue({ error: { code: '40P01' } })
      const p = withDeadlockRetry(run, 'dtr-edit')
      await vi.advanceTimersByTimeAsync(1000)
      await p
      const lines = warn.mock.calls.map((c) => { expect(c[0]).toBe('[dtr_deadlock_retry]'); return c[1] })
      expect(lines).toEqual([
        { label: 'dtr-edit', attempt: 1, code: '40P01', outcome: 'retry' },
        { label: 'dtr-edit', attempt: 2, code: '40P01', outcome: 'retry' },
        { label: 'dtr-edit', attempt: 3, code: '40P01', outcome: 'gave_up' },
      ])
    } finally { warn.mockRestore(); vi.useRealTimers() }
  })
})
