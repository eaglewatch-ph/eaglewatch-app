import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadExpiredBacklog } from '../backlog-digest-sweep'
import { buildSupervisorBacklogDigests } from '../backlog-digest'

// loadExpiredBacklog's licence leg reads the SAME population as the Licences list the digest's count line links to
// (`?tab=licences&window=expired&pending=0`): PR 1's loadAllLicenceRows over doc201_licence_due_rows, every page, no .in() over ids.

const TODAY = '2026-11-16'

type Call = { fn: string; args: Record<string, unknown> }
type RpcRow = {
  employee_id: string; full_name: string; guard_code: string | null; status: string; detachment_id: string | null; detachment_name: string | null
  supervisor_names: string[]; licence_expiry_date: string | null; renewal_in_review: boolean; submission_marker_missing: boolean
  hard_copy_state: string | null; last_notice_at: string | null; total_count: number
}
const rpcRow = (i: number, over: Partial<RpcRow> = {}): RpcRow => ({
  employee_id: `emp-${i}`, full_name: `Guard ${i}`, guard_code: null, status: 'active', detachment_id: 'det-1', detachment_name: 'Alpha',
  supervisor_names: [], licence_expiry_date: '2025-01-01', renewal_in_review: false, submission_marker_missing: false,
  hard_copy_state: null, last_notice_at: null, total_count: 0, ...over,
})

function makeAdmin(opts: { licenceRows?: RpcRow[]; licenceError?: boolean; docRows?: unknown[] } = {}) {
  const rpcCalls: Call[] = []
  const tables: string[] = []
  const inCalls: string[] = []
  const all = opts.licenceRows ?? []
  const admin = {
    from: (table: string) => {
      tables.push(table)
      const b: unknown = new Proxy({}, {
        get(_t, prop) {
          if (prop === 'then') return (res: (v: unknown) => unknown) => Promise.resolve({ data: table === 'employee_document_records' ? (opts.docRows ?? []) : [], error: null }).then(res)
          if (prop === 'in') return (col: string) => { inCalls.push(`${table}.${col}`); return b }
          return () => b
        },
      })
      return b
    },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args })
      if (opts.licenceError) return { data: null, error: { message: 'boom', code: '57014' } }
      const offset = Number(args.p_offset), limit = Number(args.p_limit)
      return { data: all.slice(offset, offset + limit).map((r) => ({ ...r, total_count: all.length })), error: null }
    },
  }
  return { admin, rpcCalls, tables, inCalls }
}

afterEach(() => vi.restoreAllMocks())

describe('loadExpiredBacklog — licence leg', () => {
  it('asks for the linked list: expired only, markerless pending counted, every guard (p_all), no detachment filter', async () => {
    const { admin, rpcCalls } = makeAdmin({ licenceRows: [rpcRow(1)] })
    await loadExpiredBacklog(admin, TODAY)
    expect(rpcCalls).toHaveLength(1)
    expect(rpcCalls[0].fn).toBe('doc201_licence_due_rows')
    expect(rpcCalls[0].args).toMatchObject({ p_today: TODAY, p_from: null, p_to: null, p_expired_only: true, p_include_pending: false, p_all: true, p_scope: null })
  })

  it('builds lesc BacklogRows from the RPC rows (employeeId, guardName, detachmentId, docKey, expiryDate)', async () => {
    const { admin } = makeAdmin({ licenceRows: [rpcRow(1, { full_name: 'Reyes, Ana', detachment_id: 'det-9', licence_expiry_date: '2024-03-04' })] })
    expect(await loadExpiredBacklog(admin, TODAY)).toEqual([
      { employeeId: 'emp-1', guardName: 'Reyes, Ana', detachmentId: 'det-9', docKey: 'lesc', expiryDate: '2024-03-04' },
    ])
  })

  it('pages past 1,000 rows (2,350 -> 3 RPC calls) and never uses .in() over ids or the old employees / submissions reads', async () => {
    const licenceRows = Array.from({ length: 2350 }, (_, i) => rpcRow(i))
    const { admin, rpcCalls, tables, inCalls } = makeAdmin({ licenceRows })
    const rows = await loadExpiredBacklog(admin, TODAY)
    expect(rows.filter((r) => r.docKey === 'lesc')).toHaveLength(2350)
    expect(rpcCalls.map((c) => [c.args.p_offset, c.args.p_limit])).toEqual([[0, 1000], [1000, 1000], [2000, 1000]])
    expect(tables).not.toContain('doc201_renewal_submissions')
    expect(tables).not.toContain('employees')
    // The only .in() left is the document-type KEY list on the document leg (7 constants), never an id list.
    expect(inCalls).toEqual(['employee_document_records.document_types.key'])
  })

  it('counts a guard whose submission marker is missing (markerless pending = on the list, flagged); a guard in review is simply not returned by the list', async () => {
    const { admin } = makeAdmin({ licenceRows: [rpcRow(1, { submission_marker_missing: true, renewal_in_review: true }), rpcRow(2)] })
    const rows = await loadExpiredBacklog(admin, TODAY)
    expect(rows.map((r) => r.employeeId)).toEqual(['emp-1', 'emp-2'])
  })

  it('a row without a licence date is skipped (a type guard: window=expired never lists one, but a null must not become an undated backlog row)', async () => {
    const { admin } = makeAdmin({ licenceRows: [rpcRow(1, { licence_expiry_date: null }), rpcRow(2)] })
    expect((await loadExpiredBacklog(admin, TODAY)).map((r) => r.employeeId)).toEqual(['emp-2'])
  })

  it('a failed licence read omits the licence rows, logs licence_count_read with a constant message, and the document rows survive', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const docRows = [{
      id: 'r1', employee_id: 'emp-d', expiry_date: '2026-10-01',
      document_types: { key: 'nbi_clearance' }, employees: { full_name: 'Doc, Guard', status: 'active', detachment_id: 'det-1' },
    }]
    const { admin } = makeAdmin({ licenceError: true, docRows })
    const rows = await loadExpiredBacklog(admin, TODAY)
    expect(rows).toEqual([{ employeeId: 'emp-d', guardName: 'Doc, Guard', detachmentId: 'det-1', docKey: 'nbi_clearance', expiryDate: '2026-10-01' }])
    const call = err.mock.calls.find((c) => objectArg(c)?.code === 'licence_count_read')
    expect(call).toBeTruthy()
    expect(typeof call![0]).toBe('string')
    expect(call![0]).not.toMatch(/boom|\$\{/)
    // The digest still builds, without a count line.
    const d = buildSupervisorBacklogDigests(rows, TODAY).get('det-1')!
    expect(d.body).not.toContain('Licences:')
    expect(d.body).toContain('Doc, Guard — NBI')
  })

  it('with licence + document rows the digest counts both and lists only the document line', async () => {
    const docRows = [{
      id: 'r1', employee_id: 'emp-1', expiry_date: '2026-10-26',
      document_types: { key: 'nbi_clearance' }, employees: { full_name: 'Guard 1', status: 'active', detachment_id: 'det-1' },
    }]
    const { admin } = makeAdmin({ licenceRows: [rpcRow(1, { licence_expiry_date: '2024-06-01' }), rpcRow(2)], docRows })
    const d = buildSupervisorBacklogDigests(await loadExpiredBacklog(admin, TODAY), TODAY).get('det-1')!
    expect(d.guards).toBe(2)
    expect(d.docs).toBe(3)
    expect(d.body.split('\n')).toEqual(['— Under a year (1 guard) —', 'Guard 1 — NBI — worst 21 days overdue', 'Licences: 2 expired — see the Licences list'])
  })
})

function objectArg(call: unknown[]): { code?: string } | undefined {
  return call.find((a) => typeof a === 'object' && a !== null) as { code?: string } | undefined
}
