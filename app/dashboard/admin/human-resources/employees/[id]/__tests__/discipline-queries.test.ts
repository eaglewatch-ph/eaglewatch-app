import { describe, it, expect, afterEach, vi } from 'vitest'

// A thenable query chain: every builder call returns it, awaiting it yields the canned reply.
const db = vi.hoisted(() => ({
  reply: { data: [] as unknown[], error: null as unknown },
  limit: undefined as number | undefined,
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/deployment-soundoff/compliance', () => ({ getArrivalComplianceForWindow: async () => [] }))
const chain = (): unknown => new Proxy({}, {
  get: (_t, prop) => {
    if (prop === 'then') return (res: (v: unknown) => unknown) => res(db.reply)
    return (...args: unknown[]) => { if (prop === 'limit') db.limit = args[0] as number; return chain() }
  },
})
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: () => chain() }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => chain() }) }))

import { listDeviationActions, listDisciplinaryRecords, listIasRecordsForGuard, listMemorandums } from '../discipline-information/queries'
import { listEmployeeOffenses } from '../offenses/queries'

afterEach(() => { db.reply = { data: [], error: null }; db.limit = undefined })

const dev = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `d${i}`, submitted_at: '2026-03-01T00:00:00Z', action_type: 'for_discipline', deviation_kind: null, deviation_category: null, reason: null }))

// Failure caught: the read stopped at 200 rows with no sign of it. Reading one extra row is how the caller knows there were more.
describe('listDeviationActions', () => {
  it('201 rows come back as the first 200 plus truncated, and 200 rows are not truncated', async () => {
    db.reply = { data: dev(201), error: null }
    const cut = await listDeviationActions('g1')
    expect(db.limit).toBe(201)
    expect(cut.rows).toHaveLength(200)
    expect(cut.rows[199].id).toBe('d199')
    expect(cut.truncated).toBe(true)
    db.reply = { data: dev(200), error: null }
    const whole = await listDeviationActions('g1')
    expect(whole.rows).toHaveLength(200)
    expect(whole.truncated).toBe(false)
  })
})

// Failure caught: a dropped connection ({ status: 0 }, no error object) read as an empty list, so the tab said "no records" for a guard who has some.
describe('discipline readers treat a status-0 reply as a failed read', () => {
  const dropped = () => { db.reply = { data: null as unknown as unknown[], error: null, status: 0 } as typeof db.reply }
  it('listDeviationActions throws', async () => { dropped(); await expect(listDeviationActions('g1')).rejects.toBeTruthy() })
  it('listDisciplinaryRecords throws', async () => { dropped(); await expect(listDisciplinaryRecords('e1')).rejects.toBeTruthy() })
  it('listMemorandums throws', async () => { dropped(); await expect(listMemorandums('e1')).rejects.toBeTruthy() })
  it('allow: a good empty reply is an empty list', async () => {
    expect(await listDisciplinaryRecords('e1')).toEqual([])
    expect(await listMemorandums('e1')).toEqual([])
  })
})

// Failure caught: a failed IAS read was returned as an empty list, so the tab said "No IAS records on file." for a guard who has some.
describe('listIasRecordsForGuard', () => {
  it('deny: an error reply throws instead of reading as empty', async () => {
    db.reply = { data: [], error: { message: 'boom' } }
    await expect(listIasRecordsForGuard('g1')).rejects.toBeTruthy()
  })
  it('allow: a good empty reply is an empty list', async () => {
    expect(await listIasRecordsForGuard('g1')).toEqual([])
  })
})

// Failure caught: a failed offenses read was returned as [], so the tab said "No offenses on record." (count 0) for a guard who has some.
describe('listEmployeeOffenses', () => {
  it('deny: an error reply returns null (a failed read), not an empty list', async () => {
    db.reply = { data: null as unknown as unknown[], error: { message: 'boom' } }
    expect(await listEmployeeOffenses('e1')).toBeNull()
  })
  it('deny: a network failure ({ status: 0 }) returns null too', async () => {
    db.reply = { data: null as unknown as unknown[], error: null, status: 0 } as typeof db.reply
    expect(await listEmployeeOffenses('e1')).toBeNull()
  })
  it('allow: a good empty reply is an empty list', async () => {
    expect(await listEmployeeOffenses('e1')).toEqual([])
  })
})
