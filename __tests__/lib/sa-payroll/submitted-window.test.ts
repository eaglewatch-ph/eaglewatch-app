import { describe, it, expect } from 'vitest'
import {
  findSubmittedWindow, loadSubmittedWindows, SUBMITTED_WINDOW_UNKNOWN,
} from '@/lib/sa-payroll/submitted-window'

const W = [{ saId: 'sa-1', periodCode: '0926', startDate: '2026-05-01', endDate: '2026-05-15' }]

describe('findSubmittedWindow', () => {
  it('a sound-off inside the Manila window is in it', () => {
    expect(findSubmittedWindow({ sa_id: 'sa-1', submitted_at: '2026-05-10T03:00:00Z' }, W)?.periodCode).toBe('0926')
  })
  it('PHT boundary: 2026-05-15 23:30 PHT (15:30Z) is inside; 2026-05-16 00:30 PHT (16:30Z on the 15th) is outside', () => {
    expect(findSubmittedWindow({ sa_id: 'sa-1', submitted_at: '2026-05-15T15:30:00Z' }, W)).not.toBeNull()
    expect(findSubmittedWindow({ sa_id: 'sa-1', submitted_at: '2026-05-15T16:30:00Z' }, W)).toBeNull()
  })
  it('PHT boundary at the start: 2026-05-01 00:30 PHT (16:30Z on Apr 30) is inside; 2026-04-30 23:30 PHT is outside', () => {
    expect(findSubmittedWindow({ sa_id: 'sa-1', submitted_at: '2026-04-30T16:30:00Z' }, W)).not.toBeNull()
    expect(findSubmittedWindow({ sa_id: 'sa-1', submitted_at: '2026-04-30T15:30:00Z' }, W)).toBeNull()
  })
  it("another SA's submitted window does not apply", () => {
    expect(findSubmittedWindow({ sa_id: 'sa-2', submitted_at: '2026-05-10T03:00:00Z' }, W)).toBeNull()
  })
})

function adminReturning(result: { data?: unknown; error?: unknown } | (() => never)) {
  const calls: { table: string; select?: string; inCol?: string; inIds?: string[]; orArgs?: unknown[] }[] = []
  const admin = {
    from: (table: string) => {
      const call: (typeof calls)[number] = { table }
      calls.push(call)
      // Awaitable and chainable, like a PostgREST builder (fetchAllRows adds order/range).
      const b: Record<string, unknown> = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
              try {
                return Promise.resolve(typeof result === 'function' ? result() : result).then(res, rej)
              } catch (e) { return Promise.reject(e).then(res, rej) }
            }
          }
          return (...args: unknown[]) => {
            if (prop === 'select') call.select = args[0] as string
            if (prop === 'in') { call.inCol = args[0] as string; call.inIds = args[1] as string[] }
            if (prop === 'or') call.orArgs = args
            return b
          }
        },
      })
      return b
    },
  }
  return { admin, calls }
}

describe('loadSubmittedWindows', () => {
  it('no SA ids → ok, no windows, no query', async () => {
    const { admin, calls } = adminReturning({ data: [] })
    expect(await loadSubmittedWindows(admin, [])).toEqual({ ok: true, windows: [] })
    expect(calls).toHaveLength(0)
  })
  it('reads only SETTLED dmcs (submitted_at is not null OR review_status <> pending: the SQL twin) for the SAs and maps the period dates', async () => {
    const { admin, calls } = adminReturning({
      data: [
        { id: 'd1', sa_id: 'sa-1', payroll_periods: { start_date: '2026-05-01', end_date: '2026-05-15', period_code: '0926' } },
        { id: 'd2', sa_id: 'sa-2', payroll_periods: null },
      ],
    })
    const res = await loadSubmittedWindows(admin, ['sa-1', 'sa-2', 'sa-1'])
    expect(res).toEqual({ ok: true, windows: [{ saId: 'sa-1', periodCode: '0926', startDate: '2026-05-01', endDate: '2026-05-15' }] })
    expect(calls[0].table).toBe('sa_payroll_dmcs')
    expect(calls[0].inCol).toBe('sa_id')
    expect(calls[0].inIds).toEqual(['sa-1', 'sa-2'])
    expect(calls[0].orArgs).toEqual(['submitted_at.not.is.null,review_status.neq.pending'])
  })
  it('a failed read is unknown, never "no windows"', async () => {
    const { admin } = adminReturning({ data: null, error: { message: 'boom' } })
    expect(await loadSubmittedWindows(admin, ['sa-1'])).toEqual({ ok: false })
  })
  it('a thrown read is unknown too', async () => {
    const { admin } = adminReturning(() => { throw new Error('network') })
    expect(await loadSubmittedWindows(admin, ['sa-1'])).toEqual({ ok: false })
  })
})

describe('SUBMITTED_WINDOW_UNKNOWN', () => {
  it('is a plain "couldn\'t check" message', () => {
    expect(SUBMITTED_WINDOW_UNKNOWN).toMatch(/Couldn't check/)
  })
})
