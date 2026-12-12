import { describe, expect, it, vi } from 'vitest'

// clearMarkerAndStub: the reject/withdraw cleanup is ONE call to the doc201_clear_renewal_marker function (migration
// 20270105100000, #2621 R1-B2). The function itself (does nothing while the submission is pending, keeps a filled stub, leaves a
// re-pointed marker alone) is proved against a real Postgres in scripts/sql-arms/20270105100000-doc201-import-confirm-lock-order.mjs
// (case r1); this file proves the TypeScript sends that call and only that call, and keeps the retry and the log.
vi.mock('server-only', () => ({}))

import { clearMarkerAndStub } from '../renewal-server'

type Res = { data?: unknown; error?: { message: string } | null }

// Scripted admin client: every rpc() consumes the next answer in order; any table access fails the test (a PostgREST
// DELETE/UPDATE here would be the pre-fix shape that cannot see the submission's status).
function makeAdmin(answers: Res[]) {
  const calls: Array<{ fn: string; args: unknown }> = []
  const queue = [...answers]
  const admin = {
    from: (table: string) => { throw new Error(`unexpected table access: ${table}`) },
    rpc: async (fn: string, args: unknown): Promise<Res> => {
      calls.push({ fn, args })
      return queue.shift() ?? { data: 0, error: null }
    },
  }
  return { admin, calls }
}

const SUB = { id: 'sub-1', employee_id: 'emp-1', document_type_id: 'type-A' }
const FAIL = { data: null, error: { message: 'boom' } }
const CALL = { fn: 'doc201_clear_renewal_marker', args: { p_submission: 'sub-1' } }

describe('clearMarkerAndStub', () => {
  it('one RPC call keyed by the submission id, no table statements (a reopened submission is refused inside the function)', async () => {
    const { admin, calls } = makeAdmin([{ data: 1 }])
    expect(await clearMarkerAndStub(admin, SUB)).toEqual({ ok: true })
    expect(calls).toEqual([CALL])
  })

  it('the function doing nothing (0 rows: pending submission, no marker, or marker re-pointed) is not an error', async () => {
    const { admin, calls } = makeAdmin([{ data: 0 }])
    expect(await clearMarkerAndStub(admin, SUB)).toEqual({ ok: true })
    expect(calls).toEqual([CALL])
  })

  it('an .error is retried once and then succeeds (the function is idempotent)', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { admin, calls } = makeAdmin([FAIL, { data: 1 }])
    expect(await clearMarkerAndStub(admin, SUB)).toEqual({ ok: true })
    expect(calls).toEqual([CALL, CALL])
    expect(log).not.toHaveBeenCalled()
    log.mockRestore()
  })

  it('a second failure returns { error } and logs a constant message with the submission id only', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { admin, calls } = makeAdmin([FAIL, FAIL])
    expect(await clearMarkerAndStub(admin, SUB)).toEqual({ error: expect.any(String) })
    expect(calls).toHaveLength(2)
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith('[doc201] renewal marker cleanup failed', { submissionId: 'sub-1' })
    log.mockRestore()
  })
})
