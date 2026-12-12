import { beforeEach, describe, expect, it, vi } from 'vitest'

// Renewals queue loaders: the pending list used to be `.limit(500)` + a client pager (the 501st pending renewal was invisible); both lists now page on
// the server with a unique order, and the in-tab Document type / Detachment filters (`rdoc` / `rdet`) narrow the rows AND the counts of both.
vi.mock('@/lib/employees/user-names', () => ({ resolveUserNames: async () => new Map() }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-27', getRequestNow: () => Date.parse('2026-11-27T05:00:00Z') }))

// The address labels come from the closed address table through the service role: a stand-in answers them (the real reads are covered in address-decision.test.ts).
const addr = vi.hoisted(() => ({
  rows: new Map<string, unknown>(),
  waiting: { ids: [] as string[], total: 0 },
  // 1-based call numbers of loadWaitingAddressIds that answer null (the read failed)
  waitingFailsAt: new Set<number>(),
  waitingCalls: 0,
  onFile: new Map<string, unknown>(),
  // the approver check labels (null = the read failed)
  labels: new Map<string, unknown>() as Map<string, unknown> | null,
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('../address-shared', () => ({ readAddressRows: async () => addr.rows, readApprovalLabels: async () => addr.labels, loadWaitingAddressIds: async () => (addr.waitingFailsAt.has(++addr.waitingCalls) ? null : addr.waiting),
  waitingAmong: async (_a: unknown, ids: string[]) => new Set(ids.filter((id) => addr.waiting.ids.includes(id))) }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => addr.onFile }))

import { countPendingSubmissions, loadDecidedSubmissions, loadPendingSubmissions, loadWaitingAddressPage } from '../queries'
import { addressSnapshot } from '@/lib/doc201/renewal-address-server'

type Call = [string, ...unknown[]]

/**
 * A chainable stand-in for the PostgREST builder over `total` synthetic rows. Like the real one, `.range()` past the last row is a 416
 * (`PGRST103`), and a query that never calls `.range()` is capped at 1000 rows.
 */
function fakeSupabase(total: number, rowExtra: Record<string, unknown> = {}) {
  const calls: Call[] = []
  const from = () => {
    const mine: Call[] = []
    const q: Record<string, unknown> = {}
    const rec = (name: string) => (...a: unknown[]) => { mine.push([name, ...a]); calls.push([name, ...a]); return q }
    for (const n of ['select', 'eq', 'neq', 'in', 'not', 'or', 'order', 'limit']) q[n] = rec(n)
    q.range = (lo: number, hi: number) => { mine.push(['range', lo, hi]); calls.push(['range', lo, hi]); return q }
    q.then = (resolve: (v: unknown) => void) => {
      const range = mine.find((c) => c[0] === 'range') as Call | undefined
      if (range) {
        const [lo, hi] = [range[1] as number, range[2] as number]
        if (lo >= total && total > 0) return resolve({ data: null, count: null, error: { code: 'PGRST103', message: 'Requested range not satisfiable' } })
        const n = Math.max(0, Math.min(hi, total - 1) - lo + 1)
        return resolve({ data: Array.from({ length: n }, (_, i) => ({ id: `s${lo + i}`, employee_id: 'e', status: 'pending', submitted_at: '2026-11-01T00:00:00Z', proposed_expiry: '2028-01-01', ...rowExtra })), count: total, error: null })
      }
      const lim = (mine.find((c) => c[0] === 'limit')?.[1] as number | undefined) ?? 1000
      return resolve({ data: Array.from({ length: Math.min(lim, total) }, (_, i) => ({ id: `s${i}`, employee_id: 'e', status: 'pending', submitted_at: '2026-11-01T00:00:00Z', proposed_expiry: '2028-01-01', ...rowExtra })), count: total, error: null })
    }
    return { select: q.select }
  }
  const client = { from: (_t: string) => { const b = from(); return { select: (...a: unknown[]) => (b.select as (...x: unknown[]) => unknown)(...a) } } }
  return { client, calls }
}

describe('pending renewals page on the server', () => {
  it('the 501st pending renewal is reachable: a later page is fetched with .range, not cut off by a 500 cap', async () => {
    const { client, calls } = fakeSupabase(600)
    const res = await loadPendingSubmissions(client, { page: 5, pageSize: 100 })
    expect(res.total).toBe(600)
    expect(res.rows).toHaveLength(100)
    expect(res.rows.map((r) => r.id)).toContain('s500') // the 501st row
    expect(calls).toContainEqual(['range', 500, 599])
    expect(calls.some((c) => c[0] === 'limit')).toBe(false)
  })

  it('orders by a unique key (id tiebreak) so no row is dropped or repeated between pages', async () => {
    const { client, calls } = fakeSupabase(40)
    await loadPendingSubmissions(client, { page: 0, pageSize: 15, sort: { key: 'guard', dir: 'asc' } })
    const orders = calls.filter((c) => c[0] === 'order').map((c) => c[1])
    expect(orders).toEqual(['employee_name', 'submitted_at', 'id'])
  })

  it('a stale page past the last page clamps to the last page instead of an empty table (416)', async () => {
    const { client } = fakeSupabase(40)
    const res = await loadPendingSubmissions(client, { page: 9, pageSize: 15 })
    expect(res.page).toBe(2)
    expect(res.total).toBe(40)
    expect(res.rows).toHaveLength(10) // 40 rows, 15 per page: the last page holds 10
  })

  it('a stale page on the decided history clamps the same way', async () => {
    const { client } = fakeSupabase(40)
    const res = await loadDecidedSubmissions(client, 9, 15, null)
    expect(res.page).toBe(2)
    expect(res.rows).toHaveLength(10)
  })
})

describe('stuck claims (#2745)', () => {
  // Catches: a claim whose approval never finished staying invisible (History shows it "Approved", approve and reject refuse it).
  it('the waiting list asks for pending rows AND claims older than the cutoff, and shows a stale claim as a pending row marked stuck', async () => {
    const { client, calls } = fakeSupabase(1, { status: 'approved', claim_id: 'c1', decided_at: '2026-11-27T04:00:00Z' })
    const res = await loadPendingSubmissions(client, { page: 0, pageSize: 15 })
    expect(calls).toContainEqual(['or', 'status.eq.pending,and(status.eq.approved,claim_id.not.is.null,decided_at.lt.2026-11-27T04:55:00.000Z)'])
    expect(res.rows[0]).toMatchObject({ status: 'pending', stuckClaim: true })
  })

  it('a fresh claim (an apply may still be running) stays approved, is not marked stuck, and History keeps it', async () => {
    const { client, calls } = fakeSupabase(1, { status: 'approved', claim_id: 'c1', decided_at: '2026-11-27T04:58:00Z' })
    const res = await loadDecidedSubmissions(client, 0, 15)
    expect(calls).toContainEqual(['or', 'status.neq.approved,claim_id.is.null,decided_at.gte.2026-11-27T04:55:00.000Z'])
    expect(res.rows[0]).toMatchObject({ status: 'approved', stuckClaim: false })
  })
})

describe('the expiry sort orders by the recorded date (#3320)', () => {
  // Catches: a renewal proposed for January and corrected to December sorting by January while the History table shows December.
  it('History sorts Expiry by recorded_expiry; the waiting list by proposed_expiry (the date it shows)', async () => {
    const { client, calls } = fakeSupabase(3)
    await loadPendingSubmissions(client, { page: 0, pageSize: 15, sort: { key: 'expiry', dir: 'asc' } })
    await loadDecidedSubmissions(client, 0, 15, { key: 'expiry', dir: 'asc' })
    const ordered = calls.filter((c) => c[0] === 'order').map((c) => c[1])
    expect(ordered.filter((c) => c === 'recorded_expiry')).toHaveLength(1)
    expect(ordered.filter((c) => c === 'proposed_expiry')).toHaveLength(1)
  })
})

describe('document / rdet / SA group filters reach both queries', () => {
  beforeEach(() => vi.clearAllMocks())

  it('pending and decided are both narrowed by document key and detachment id (rows and the exact count alike)', async () => {
    const { client, calls } = fakeSupabase(5)
    await loadPendingSubmissions(client, { page: 0, pageSize: 15, docFilter: { include: ['nbi_clearance', 'security_license'] }, renewalDetachmentId: 'det-1' })
    expect(calls).toContainEqual(['in', 'document_key', ['nbi_clearance', 'security_license']])
    expect(calls).toContainEqual(['eq', 'detachment_id', 'det-1'])
    calls.length = 0
    await loadDecidedSubmissions(client, 0, 15, null, { docFilter: { include: ['nbi_clearance', 'security_license'] }, renewalDetachmentId: 'det-1' })
    expect(calls).toContainEqual(['in', 'document_key', ['nbi_clearance', 'security_license']])
    expect(calls).toContainEqual(['eq', 'detachment_id', 'det-1'])
  })

  // Catches: an SA group picked on Renewals reaching only one of the two lists (or neither), so the pager total disagrees with the group.
  it('an SA group narrows both lists to its detachments in one .in()', async () => {
    const { client, calls } = fakeSupabase(5)
    await loadPendingSubmissions(client, { page: 0, pageSize: 15, saDetachmentIds: ['d1', 'd2'] })
    expect(calls).toContainEqual(['in', 'detachment_id', ['d1', 'd2']])
    calls.length = 0
    await loadDecidedSubmissions(client, 0, 15, null, { saDetachmentIds: ['d1', 'd2'] })
    expect(calls).toContainEqual(['in', 'detachment_id', ['d1', 'd2']])
  })

  // Catches: "Other 201 documents" ticked beside a narrowed selection dropping every non-grid renewal (a type outside the eight grid columns).
  it('an exclude filter keeps documents outside the grid: everything but the unticked ones', async () => {
    const { client, calls } = fakeSupabase(5)
    await loadDecidedSubmissions(client, 0, 15, null, { docFilter: { exclude: ['drug_test', 'chest_xray'] } })
    expect(calls).toContainEqual(['not', 'document_key', 'in', '(drug_test,chest_xray)'])
  })

  it('no filter writes no document / detachment clause', async () => {
    const { client, calls } = fakeSupabase(5)
    await loadPendingSubmissions(client, { page: 0, pageSize: 15 })
    expect(calls.filter((c) => ['eq', 'in', 'not'].includes(c[0]) && (c[1] === 'document_key' || c[1] === 'detachment_id'))).toEqual([])
  })
})

describe('the list payload carries address LABELS only', () => {
  it('serialises no street / barangay / city / province text for a pending row with a proposal, a waiting decided row, or an unreadable address table', async () => {
    const onFile = { street: 'Secret Street 9', barangay: 'Secret Brgy', city: 'Secretville', province: 'Secret Prov' }
    addr.onFile = new Map([['e', onFile]])
    addr.waiting = { ids: ['s0'], total: 1 }
    addr.rows = new Map([['s0', { submission_id: 's0', address_check: 'different', address_decision: null, address_on_file_hash: addressSnapshot('e', { ...onFile, street: 'Older Street' }) }]])
    const { client } = fakeSupabase(1)
    const pending = await loadPendingSubmissions(client, { page: 0, pageSize: 15 })
    expect(pending.rows[0].address).toEqual({ check: 'different', decision: null, waiting: true, changedSinceUpload: true })
    expect(JSON.stringify(pending)).not.toMatch(/Secret|Older Street/)
    const decided = await loadDecidedSubmissions(client, 0, 15)
    expect(JSON.stringify(decided)).not.toMatch(/Secret|Older Street/)
  })

  it('marks every row unavailable (never "no address") when the address read fails', async () => {
    addr.rows = null as unknown as Map<string, unknown>
    const { client } = fakeSupabase(1)
    const pending = await loadPendingSubmissions(client, { page: 0, pageSize: 15 })
    expect(pending.rows[0].address?.check).toBe('unavailable')
  })
})

describe('the bulk address stamp', () => {
  // Catches: the stamp (an unsalted hash of employee id + address) reaching a viewer who cannot approve, who could test guessed addresses against it offline.
  it("a view-only viewer's queue rows carry no address stamp; an editor's carry the hash of the address on file", async () => {
    const onFile = { street: 'Stamp Street 1', barangay: null, city: 'Stampville', province: null }
    addr.onFile = new Map([['e', onFile]]); addr.rows = new Map(); addr.waiting = { ids: [], total: 0 }; addr.labels = new Map()
    const { client } = fakeSupabase(1, { document_key: 'nbi_clearance' })
    const editor = await loadPendingSubmissions(client, { page: 0, pageSize: 15, canEdit: true })
    expect(editor.rows[0].addressStamp).toBe(addressSnapshot('e', onFile))
    expect(JSON.stringify(editor)).not.toMatch(/Stamp Street|Stampville/)
    const viewOnly = await loadPendingSubmissions(client, { page: 0, pageSize: 15, canEdit: false })
    expect(viewOnly.rows[0].addressStamp).toBeNull()
    const unknown = await loadPendingSubmissions(client, { page: 0, pageSize: 15 })
    expect(unknown.rows[0].addressStamp).toBeNull() // fails closed when the caller does not say
  })
})

describe('the approver check on a History row', () => {
  const label = (over: object = {}) => ({ submission_id: 's0', approver_check: 'corrected', via_bulk: false, checked_at: '2026-12-01T03:00:00Z', address_decision: null, ...over })
  beforeEach(() => {
    addr.onFile = new Map(); addr.rows = new Map(); addr.waiting = { ids: [], total: 0 }; addr.labels = new Map()
  })

  it('carries kind, date, waiting and decision, and keeps them for a row with no proposal row (the early return must not drop the label)', async () => {
    // A legacy or "same" row whose approver typed a different address: dropping the label would hide the only Decide entry point for it.
    addr.labels = new Map([['s0', label()]])
    addr.waiting = { ids: ['s0'], total: 1 }
    const { client } = fakeSupabase(2)
    const res = await loadDecidedSubmissions(client, 0, 15)
    expect(res.rows[0].approverCheck).toEqual({ kind: 'corrected', checkedAt: '2026-12-01T03:00:00Z', waiting: true, decision: null })
    expect(res.rows[0].address).toBeNull()
    // an unowned row (abandoned, provisional) is simply absent from the database answer: no label
    expect(res.rows[1].approverCheck).toBeNull()
  })

  it('serialises no address text for a decided check (labels only)', async () => {
    const onFile = { street: 'Secret Street 9', barangay: 'Secret Brgy', city: 'Secretville', province: 'Secret Prov' }
    addr.onFile = new Map([['e', onFile]])
    addr.labels = new Map([['s0', label({ approver_check: 'matches', address_decision: 'applied' })]])
    const { client } = fakeSupabase(1)
    const res = await loadDecidedSubmissions(client, 0, 15)
    expect(res.rows[0].approverCheck).toEqual({ kind: 'matches', checkedAt: '2026-12-01T03:00:00Z', waiting: false, decision: 'applied' })
    expect(JSON.stringify(res)).not.toMatch(/Secret/)
  })

  it('marks every row unavailable when the approval labels cannot be read (a failed label read must not look like "no check")', async () => {
    addr.labels = null
    const { client } = fakeSupabase(1)
    const res = await loadDecidedSubmissions(client, 0, 15)
    expect(res.rows[0].address?.check).toBe('unavailable')
    expect(res.rows[0].approverCheck).toBeNull()
  })
})

describe('a failed read is never an all-clear', () => {
  const failing = (error: unknown) => {
    const q: Record<string, unknown> = {}
    for (const n of ['select', 'eq', 'neq', 'or', 'order', 'range']) q[n] = () => q
    q.then = (resolve: (v: unknown) => void) => resolve({ data: null, count: null, error })
    return { from: () => q }
  }

  // Catches: the waiting list answering an empty page on a read error, which the tab printed as "No renewals waiting".
  it('the waiting list says failed, keeps the requested page and logs the failure', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await loadPendingSubmissions(failing({ code: '57014', message: 'timeout' }), { page: 2, pageSize: 15 })
    expect(res).toEqual({ rows: [], total: 0, page: 2, failed: true })
    expect(log).toHaveBeenCalledWith('[doc201] loadPendingSubmissions', expect.anything())
    log.mockRestore()
  })

  // Catches: History answering page 0 on a read error, so Retry re-read page 1 and dropped the admin's place; and an empty page with no failed flag,
  // which the tab printed as "No decided submissions yet".
  it('the decided history says failed and keeps the requested page', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await loadDecidedSubmissions(failing({ code: '57014', message: 'timeout' }), 3, 15)
    expect(res).toEqual({ rows: [], total: 0, page: 3, failed: true })
    expect(log).toHaveBeenCalledWith('[doc201] loadDecidedSubmissions', expect.anything())
    log.mockRestore()
  })

  // Catches: each of the four failure returns of the addresses-to-check list answering page 0 (Retry landing on page 1).
  it.each([
    ['the first read', [1]],
    ['the probe for the last page', [2]],
    ['the re-read of the last page', [3]],
  ])('the addresses-to-check list keeps the requested page when %s fails', async (_name, failsAt) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    addr.waitingFailsAt = new Set(failsAt); addr.waitingCalls = 0
    addr.waiting = { ids: failsAt[0] === 1 ? ['s1'] : [], total: 40 } // an empty page past the end sends the loader to the probe and the re-read
    const res = await loadWaitingAddressPage({}, 4, 10)
    expect(res).toMatchObject({ rows: [], total: 0, page: 4, ok: false })
    addr.waitingFailsAt = new Set(); addr.waiting = { ids: [], total: 0 }
    log.mockRestore()
  })

  it('the addresses-to-check list keeps the requested page when the rows cannot be read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    addr.waitingFailsAt = new Set(); addr.waitingCalls = 0; addr.waiting = { ids: ['s1'], total: 1 }
    const res = await loadWaitingAddressPage(failing({ code: '57014' }), 4, 10)
    expect(res).toMatchObject({ rows: [], total: 0, page: 4, ok: false })
    addr.waiting = { ids: [], total: 0 }
    log.mockRestore()
  })

  // Catches: a failed count shown (or reused by a later caller) as zero waiting renewals.
  it('the tab badge count is null, not 0, when its read fails; a real count still comes back', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await countPendingSubmissions(failing({ code: '57014' }))).toBeNull()
    expect(log).toHaveBeenCalledWith('[doc201] countPendingSubmissions', expect.anything())
    const ok = { from: () => { const q: Record<string, unknown> = {}; for (const n of ['select', 'eq', 'or']) q[n] = () => q; q.then = (r: (v: unknown) => void) => r({ count: 7, error: null }); return q } }
    expect(await countPendingSubmissions(ok)).toBe(7)
    log.mockRestore()
  })
})
