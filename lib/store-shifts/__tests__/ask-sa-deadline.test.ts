// lib/store-shifts/__tests__/ask-sa-deadline.test.ts
//
// runBoundedWithDeadline: runBounded plus a per-item deadline. An item still running at the cut-off is ABANDONED (comes back
// `started: false`, late result ignored) so the bulk "Ask SAs" action can report its pairs `not_started` and never claim them.
import { describe, expect, it, vi } from 'vitest'
import { ASK_SA_RESERVE_MS, ASK_SA_TIME_BUDGET_MS, runBoundedWithDeadline } from '../ask-sa-eligibility'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

describe('constants', () => {
  it('reserves at least 10 s of the 45 s budget for the RPC, emails and reporting', () => {
    expect(ASK_SA_TIME_BUDGET_MS).toBe(45_000)
    expect(ASK_SA_RESERVE_MS).toBeGreaterThanOrEqual(10_000)
    expect(ASK_SA_TIME_BUDGET_MS - ASK_SA_RESERVE_MS).toBeGreaterThan(0)
  })
})

describe('runBoundedWithDeadline', () => {
  it('returns every result in slot order when all finish in time', async () => {
    const res = await runBoundedWithDeadline([1, 2, 3], async (n) => n * 10, { concurrency: 2, now: Date.now, deadlineAt: Date.now() + 5_000 })
    expect(res).toEqual([{ started: true, value: 10 }, { started: true, value: 20 }, { started: true, value: 30 }])
  })

  it('items never started (deadline already past between starts) come back started:false and the worker is not called for them', async () => {
    let t = 0
    const worker = vi.fn(async (n: number) => { t += 60; return n })
    const res = await runBoundedWithDeadline([1, 2, 3, 4], worker, { concurrency: 1, now: () => t, deadlineAt: 100 })
    // t = 0 -> start 1 (t=60) -> start 2 (t=120) -> deadline reached before 3
    expect(res.map((r) => r.started)).toEqual([true, true, false, false])
    expect(worker).toHaveBeenCalledTimes(2)
  })

  it('a lookup ALREADY RUNNING that crosses the deadline is abandoned: started:false, its late result is ignored', async () => {
    const finished: number[] = []
    const t0 = Date.now()
    const res = await runBoundedWithDeadline([1, 2], async (n) => {
      await sleep(n === 1 ? 5 : 200) // item 2 outlives the 60 ms deadline
      finished.push(n)
      return n
    }, { concurrency: 2, now: Date.now, deadlineAt: t0 + 60 })
    expect(res).toEqual([{ started: true, value: 1 }, { started: false }])
    expect(Date.now() - t0).toBeLessThan(180) // the run did not wait for the stuck item
    await sleep(220)
    expect(finished).toEqual([1, 2]) // it did finish, late: the result was ignored all the same
  })

  it('a rejection from an abandoned item does not surface (no unhandled rejection) and does not fail the run', async () => {
    const res = await runBoundedWithDeadline([1], async () => { await sleep(80); throw new Error('late boom') },
      { concurrency: 1, now: Date.now, deadlineAt: Date.now() + 20 })
    expect(res).toEqual([{ started: false }])
    await sleep(120) // the vitest run fails on an unhandled rejection
  })

  it('a worker that throws BEFORE the deadline rejects the run (callers catch per item, as runBounded documents)', async () => {
    await expect(runBoundedWithDeadline([1], async () => { throw new Error('boom') }, { concurrency: 1, now: Date.now, deadlineAt: Date.now() + 1_000 }))
      .rejects.toThrow('boom')
  })

  it('an infinite deadline never abandons anything (setTimeout would clamp it to 1 ms)', async () => {
    const res = await runBoundedWithDeadline([1], async () => { await sleep(30); return 'late' }, { concurrency: 1, now: Date.now, deadlineAt: Number.POSITIVE_INFINITY })
    expect(res).toEqual([{ started: true, value: 'late' }])
  })

  it('a deadline already past starts nothing', async () => {
    const worker = vi.fn(async () => 1)
    const res = await runBoundedWithDeadline([1, 2], worker, { concurrency: 4, now: () => 10, deadlineAt: 10 })
    expect(res).toEqual([{ started: false }, { started: false }])
    expect(worker).not.toHaveBeenCalled()
  })
})
