import { afterEach, describe, expect, it, vi } from 'vitest'
import { reopenModule } from '../reopen'

/** A service client where every table read finds a completed module, the next-cycle insert fails, and the database
 *  function (when called) reports the same failure. `writes` lists what was written outside that function. */
function failingAdmin() {
  const writes: string[] = []
  const rows: Record<string, unknown> = {
    training_modules: { id: 'm-1', curriculum_id: 'c-1', refresher_scope: 'full', status: 'published' },
    training_module_completions: { id: 'cy-1', cycle: 1, completed_at: '2026-01-01T00:00:00Z' },
  }
  const rpc = vi.fn(async () => ({ data: null, error: { code: '23514', message: 'refused' } }))
  const from = (table: string) => {
    const q: Record<string, unknown> = {}
    for (const k of ['select', 'eq', 'is', 'in']) q[k] = () => q
    q.maybeSingle = async () => ({ data: rows[table] ?? null, error: null })
    q.update = () => { writes.push(`update ${table}`); return q }
    q.upsert = async () => ({ error: { code: '23514', message: 'refused' } })
    q.then = (done: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(done)
    return q
  }
  return { admin: { from, rpc }, writes, rpc }
}

describe('reopenModule', () => {
  afterEach(() => { vi.restoreAllMocks() })

  // Catches a retake that retires the guard's completed cycle in one call and fails to create the next one in another,
  // leaving no live cycle that a retry could ever select.
  it('a failed reopen leaves nothing half-written: the whole retake is one database call', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { admin, writes, rpc } = failingAdmin()
    const res = await reopenModule(admin, 'e-1', 'm-1', { source: 'retake' })
    expect(res).toEqual({ ok: false, error: 'Could not reopen the module. Please try again.' })
    expect(writes).toEqual([])
    expect(rpc.mock.calls).toEqual([['reopen_training_module', { p_module_id: 'm-1', p_source: 'retake', p_employee_id: 'e-1' }]])
  })

  // Catches the two "nothing to do" answers being shown as success, or as each other.
  it.each([
    [null, { ok: false, error: 'Module not available.' }],
    [{ reopened: 0, replayed: false }, { ok: false, error: 'This module is not completed yet.' }],
    [{ reopened: 1, replayed: false }, { ok: true }],
  ])('the function answering %j gives the matching result', async (data, expected) => {
    const rpc = vi.fn(async () => ({ data, error: null }))
    expect(await reopenModule({ rpc }, 'e-1', 'm-1', { source: 'retake' })).toEqual(expected)
  })
})
