import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  all: vi.fn(async (..._a: unknown[]) => [] as unknown[]),
  overview: vi.fn(async (..._a: unknown[]) => ({ counts: [] as unknown[], pastDue: null as number | null })),
  delivery: vi.fn(async (..._a: unknown[]) => new Map<string, unknown>()),
  dets: [{ id: 'd1', name: 'Alpha' }] as unknown[],
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: () => ({ select: () => ({ order: () => ({}) }) }) }) }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async (build: () => unknown) => { build(); return h.dets } }))
vi.mock('@/lib/doc201/copy-status', () => ({
  loadCopyStatusList: h.all, loadHardCopyOverview: h.overview, loadPromiseDeliveryState: h.delivery,
}))
vi.mock('@/lib/doc201/employee-types', () => ({ loadEmployeeTypes: async () => new Map([['e1', 'supervisor']]) }))
vi.mock('@/lib/admin-rbac/access', () => ({ canViewSection: (a: { sections: string[] }, k: string) => a.sections.includes(k) }))

import { canSeePromiseDelivery, loadHardCopyList, loadHardCopyOverview, loadOutstandingHardCopies } from '../hard-copy-queries'

const row = (over: Record<string, unknown> = {}) => ({
  employee_id: 'e1', guard_name: 'Ana', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Alpha', doc_key: 'nbi_clearance', doc_label: 'NBI', lane: 'current',
  lane_state: 'active', possession: 'with_guard', deadline: 'overdue', due_date: '2026-11-01', overdue_days: 8, promise_id: 'p1', promiser_role: 'guard',
  promiser_name: 'Ana', collected_by_name: null, collected_on: null, ...over,
})

beforeEach(() => { h.all.mockReset(); h.overview.mockReset(); h.delivery.mockReset(); h.delivery.mockResolvedValue(new Map()); h.dets = [{ id: 'd1', name: 'Alpha' }] })

describe('canSeePromiseDelivery', () => {
  const acc = (isAdmin: boolean, sections: string[]) => ({ isAdmin, sections }) as never
  it('needs the admin tier AND deployment or human-resources view', () => {
    expect(canSeePromiseDelivery(null)).toBe(false)
    expect(canSeePromiseDelivery(acc(false, ['deployment', 'human-resources']))).toBe(false)
    expect(canSeePromiseDelivery(acc(true, ['payroll']))).toBe(false)
    expect(canSeePromiseDelivery(acc(true, ['deployment']))).toBe(true)
    expect(canSeePromiseDelivery(acc(true, ['human-resources']))).toBe(true)
  })
})

describe('role tag data (employee_type)', () => {
  it('attaches employee_type to the Outstanding rows and to both promise lists; unknown ids stay null', async () => {
    h.all.mockResolvedValue([row({ lane_state: 'active' }), row({ employee_id: 'e2', lane_state: 'active' })])
    const out = await loadOutstandingHardCopies('hard_missing', null, '2026-11-09')
    expect(out!.map((r) => [r.employeeId, r.employeeType])).toEqual([['e1', 'supervisor'], ['e2', null]])
    const noDelivery = await loadHardCopyList('overdue', '2026-11-09', false)
    expect(noDelivery!.map((r) => r.employeeType)).toEqual(['supervisor', null])
    const withDelivery = await loadHardCopyList('supervisors', '2026-11-09', true)
    expect(withDelivery!.map((r) => r.employeeType)).toEqual(['supervisor', null])
  })
})

describe('loadHardCopyOverview: the headline tile\'s past-due figure (#2064)', () => {
  it('reads the card and the past-due total through ONE overview call, with the caller\'s client and the day', async () => {
    h.overview.mockResolvedValue({ counts: [], pastDue: 7 })
    const out = await loadHardCopyOverview('2026-11-09')
    expect(out.pastDue).toBe(7)
    expect(h.overview).toHaveBeenCalledTimes(1)
    expect(h.overview).toHaveBeenCalledWith(expect.anything(), '2026-11-09')
  })
  it('a real 0 is 0; a failed read is null for both parts (never 0)', async () => {
    h.overview.mockResolvedValue({ counts: [], pastDue: 0 })
    expect((await loadHardCopyOverview('2026-11-09')).pastDue).toBe(0)
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.overview.mockRejectedValue(new Error('rpc down'))
    expect(await loadHardCopyOverview('2026-11-09')).toEqual({ card: null, pastDue: null })
    err.mockRestore()
  })
  it('a past-due total the RPC could not give stays null while the card still rolls up', async () => {
    h.overview.mockResolvedValue({ counts: [{ detachment_id: 'd1', doc_key: 'nbi_clearance', lane: 'current', hard_missing: 1, promised: 0, overdue: 0, with_supervisor: 0 }], pastDue: null })
    const out = await loadHardCopyOverview('2026-11-09')
    expect(out.pastDue).toBeNull()
    expect(out.card).toHaveLength(1)
  })
})

describe('loadHardCopyList', () => {
  it('asks the projection for the right filter, drops cancelled lanes and never reads delivery state without permission', async () => {
    h.all.mockResolvedValue([row(), row({ employee_id: 'e2', lane_state: 'cancelled' })])
    const rows = await loadHardCopyList('overdue', '2026-11-09', false)
    expect(h.all).toHaveBeenCalledWith(expect.anything(), { today: '2026-11-09', filter: 'promise_overdue' })
    expect(rows).toHaveLength(1)
    expect(rows![0]).not.toHaveProperty('delivery')
    expect(h.delivery).not.toHaveBeenCalled()
    await loadHardCopyList('supervisors', '2026-11-09', false)
    expect(h.all).toHaveBeenLastCalledWith(expect.anything(), { today: '2026-11-09', filter: 'with_supervisor' })
  })
  it('attaches delivery state when allowed; a failing delivery read keeps the list (delivery null) and logs a constant message', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.all.mockResolvedValue([row()])
    h.delivery.mockResolvedValueOnce(new Map([['p1', { promise_id: 'p1', state: 'failed', sent_at: null, attempts: 3 }]]))
    expect((await loadHardCopyList('overdue', '2026-11-09', true))![0].delivery).toEqual({ state: 'failed', sentAt: null })
    h.delivery.mockRejectedValueOnce(new Error('boom'))
    expect((await loadHardCopyList('overdue', '2026-11-09', true))![0].delivery).toBeNull()
    expect(err).toHaveBeenCalledWith('[doc201] loadHardCopyList delivery', expect.objectContaining({ error: expect.any(Error) }))
    err.mockRestore()
  })
  it('a failed list read is null (the card says so), never an empty "nothing overdue"', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.all.mockRejectedValue(new Error('rpc down'))
    expect(await loadHardCopyList('overdue', '2026-11-09', true)).toBeNull()
    expect(err).toHaveBeenCalledWith('[doc201] loadHardCopyList', expect.objectContaining({ error: expect.any(Error) }))
    err.mockRestore()
  })
})

describe('card / drill parity', () => {
  // Detachment d1 on 2026-11-09. Hard copy missing, as the projection (doc201_copy_status) lists it, one row per guard x document x lane:
  const proj = (over: Record<string, unknown>) => row({ is_expired: false, soft_state: 'none', expiry_date: '2026-12-01', doc_label: 'Doc', ...over })
  const fixture = [
    proj({ employee_id: 'g1', doc_key: 'nbi_clearance', doc_label: 'NBI' }),
    // a type that never expires (document_types.requires_expiry = false): undated, not expired -> counted
    proj({ employee_id: 'g1', doc_key: 'training_sbr', doc_label: 'Training / SBR Cert', expiry_date: null }),
    // a dated type whose record has no expiry (and no renewal in flight): undated, not expired -> counted
    proj({ employee_id: 'g2', doc_key: 'medical_cert', doc_label: 'Medical Certificate', expiry_date: null }),
    // not on the card: expired, a pending renewal's paper, a cancelled lane
    proj({ employee_id: 'g3', doc_key: 'nbi_clearance', is_expired: true, expiry_date: '2026-10-01' }),
    proj({ employee_id: 'g4', doc_key: 'nbi_clearance', lane: 'pending' }),
    proj({ employee_id: 'g5', doc_key: 'nbi_clearance', lane_state: 'cancelled' }),
  ]
  // What doc201_hard_copy_counts_by_detachment returns for the same data: current lane, NOT is_expired, per doc key (3 documents, undated included).
  const counts = [
    { detachment_id: 'd1', doc_key: 'nbi_clearance', lane: 'current', hard_missing: 1, promised: 0, overdue: 0, with_supervisor: 0 },
    { detachment_id: 'd1', doc_key: 'training_sbr', lane: 'current', hard_missing: 1, promised: 0, overdue: 0, with_supervisor: 0 },
    { detachment_id: 'd1', doc_key: 'medical_cert', lane: 'current', hard_missing: 1, promised: 0, overdue: 0, with_supervisor: 0 },
  ]
  it('the number on the card equals the rows its drill lists, undated documents included', async () => {
    h.overview.mockResolvedValue({ counts, pastDue: 0 })
    h.all.mockResolvedValue(fixture)
    const { card } = await loadHardCopyOverview('2026-11-09')
    const rows = await loadOutstandingHardCopies('hard_missing', 'd1', '2026-11-09')
    expect(h.all).toHaveBeenLastCalledWith(expect.anything(), { today: '2026-11-09', detachmentId: 'd1', filter: 'hard_missing' })
    expect(card![0].hardMissing).toBe(3)
    expect(rows).toHaveLength(card![0].hardMissing)
    expect(rows!.map((r) => r.docKey).sort()).toEqual(['medical_cert', 'nbi_clearance', 'training_sbr'])
  })
  it('a failed projection read is null (the view says so), never an empty list that would contradict the card', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.all.mockRejectedValue(new Error('rpc down'))
    expect(await loadOutstandingHardCopies('hard_missing', 'd1', '2026-11-09')).toBeNull()
    expect(err).toHaveBeenCalledWith('[doc201] loadOutstandingHardCopies', expect.objectContaining({ detachmentId: 'd1' }))
    err.mockRestore()
  })
})

describe('loadHardCopyOverview card', () => {
  it('rolls the counts up with detachment names; a failed read is null, not an empty table', async () => {
    h.overview.mockResolvedValue({ counts: [{ detachment_id: 'd1', doc_key: 'nbi_clearance', lane: 'current', hard_missing: 4, promised: 0, overdue: 2, with_supervisor: 0 }], pastDue: 5 })
    expect(await loadHardCopyOverview('2026-11-09')).toEqual({
      card: [{ detachmentId: 'd1', detachmentName: 'Alpha', hardMissing: 4, promised: 0, overdue: 2, withSupervisor: 0 }], pastDue: 5,
    })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.overview.mockRejectedValue(new Error('down'))
    expect((await loadHardCopyOverview('2026-11-09')).card).toBeNull()
    err.mockRestore()
  })
})

// Through the REAL overview loader (#2064): one json call; a fallback while the migration is undeployed that still yields BOTH parts; a failure that is null, not 0.
describe('loadHardCopyOverview with the real overview loader', () => {
  const OV_FN = 'doc201_hard_copy_overview_json'
  const grp = { detachment_id: 'd1', doc_key: 'nbi_clearance', lane: 'current', hard_missing: 4, promised: 0, overdue: 2, with_supervisor: 0 }
  const useReal = async (rpc: (fn: string) => unknown) => {
    const actual = await vi.importActual<typeof import('@/lib/doc201/copy-status')>('@/lib/doc201/copy-status')
    h.overview.mockImplementation((_s: unknown, today: unknown) => actual.loadHardCopyOverview({ rpc: vi.fn(rpc) }, today as string))
  }
  const card = [{ detachmentId: 'd1', detachmentName: 'Alpha', hardMissing: 4, promised: 0, overdue: 2, withSupervisor: 0 }]

  it('uses the single overview rpc for the card and the total', async () => {
    const seen: string[] = []
    await useReal((fn) => { seen.push(fn); return Promise.resolve({ data: { counts: [grp], past_due_total: 9 }, error: null }) })
    expect(await loadHardCopyOverview('2026-11-09')).toEqual({ card, pastDue: 9 })
    expect(seen).toEqual([OV_FN])
  })

  it('falls back to the two older reads on PGRST202 (migration not applied yet) and still returns both parts', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const seen: string[] = []
    await useReal((fn) => {
      seen.push(fn)
      if (fn === OV_FN) return Promise.resolve({ data: null, error: { code: 'PGRST202', message: 'missing' } })
      if (fn === 'doc201_hard_copy_counts_by_detachment_json') return Promise.resolve({ data: [grp], error: null })
      return Promise.resolve({ data: 3, error: null })   // doc201_copy_status_count
    })
    expect(await loadHardCopyOverview('2026-11-09')).toEqual({ card, pastDue: 3 })
    expect(seen[0]).toBe(OV_FN)
    expect(seen).toContain('doc201_hard_copy_counts_by_detachment_json')
    expect(seen).toContain('doc201_copy_status_count')
    warn.mockRestore()
  })

  it('any other error is not swallowed: both parts are null ("couldn\'t load"), never zero', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const seen: string[] = []
    await useReal((fn) => { seen.push(fn); return Promise.resolve({ data: null, error: { code: '57014', message: 'statement timeout' } }) })
    expect(await loadHardCopyOverview('2026-11-09')).toEqual({ card: null, pastDue: null })
    expect(seen).toEqual([OV_FN])
    err.mockRestore()
  })
})
