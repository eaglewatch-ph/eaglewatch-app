import { describe, it, expect, vi, beforeEach } from 'vitest'

// The REAL run cadences (createDigestRunCadence + its release rule) run over a stubbed registry/claim; only the I/O edges are mocked.
vi.mock('server-only', () => ({}))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: () => '2026-10-12' }))
const hrOnlyRead = vi.fn()
const inserted = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      // detachments name read and the threshold stamp both resolve through this chain; document_types is the HR-only read.
      let from = 0
      let to = 999 // the API's response cap
      const answer = () => {
        if (table !== 'document_types') return { data: [{ id: 'd1', name: 'Alpha' }], error: null }
        const r = hrOnlyRead()
        return { ...r, data: r.data?.slice(from, to + 1) ?? r.data }
      }
      const q: Record<string, unknown> = { table, then: (res: (v: unknown) => unknown) => res(answer()) }
      for (const m of ['select', 'in', 'update', 'eq', 'not', 'is', 'order']) q[m] = () => q
      q.insert = (rows: unknown) => { inserted(table, rows); return q }
      q.range = (a: number, b: number) => { from = a; to = Math.min(b, a + 999); return q }
      return q
    },
  }),
}))
const fetchAllRows = vi.fn()
// the records read is stubbed; the document_types read goes through the real pager
vi.mock('@/lib/dashboard/fetch-all-rows', async (orig) => {
  const real = await orig<typeof import('@/lib/dashboard/fetch-all-rows')>()
  return { fetchAllRows: (build: () => { table: string }) => (build().table === 'document_types' ? real.fetchAllRows(build) : fetchAllRows(build)) }
})
const isKindDisabled = vi.fn()
const resolveDispatch = vi.fn()
vi.mock('@/lib/notifications/dispatch', () => ({ isKindDisabled: (...a: unknown[]) => isKindDisabled(...a), resolveDispatch: (...a: unknown[]) => resolveDispatch(...a) }))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))
const notifySupervisors = vi.fn()
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: (...a: unknown[]) => notifySupervisors(...a) }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ email_digest_cadence: 'daily' }) }))
const claim = vi.fn()
const release = vi.fn()
vi.mock('@/lib/notifications/email-throttle', () => ({ claimEmailThrottle: (...a: unknown[]) => claim(...a), releaseEmailThrottle: (...a: unknown[]) => release(...a) }))

import { runDocumentReminderSweep } from '../document-reminder-sweep'

const ADMIN_SLOT = 'cadence:admin:document.expiry_digest'
const SUP_SLOT = 'cadence:supervisor:document.expiry_digest'
// An already-expired, never-reminded document of an active guard at detachment d1: it crosses the "expired" tier today.
const expiredRecord = {
  id: 'r1', employee_id: 'e1', expiry_date: '2026-10-01', reminded_thresholds: [],
  document_types: { reminder_days: [60, 30, 7], label: 'NBI clearance', key: 'nbi' },
  employees: { full_name: 'Guard One', status: 'active', detachment_id: 'd1', user_id: null, linked_user_ids: [] },
}

beforeEach(() => {
  vi.clearAllMocks()
  claim.mockResolvedValue(true)
  isKindDisabled.mockResolvedValue(true)
  release.mockResolvedValue(undefined)
  notifyAdmins.mockResolvedValue({ emailSent: true })
  notifySupervisors.mockResolvedValue({ emailSent: true })
  fetchAllRows.mockResolvedValue([expiredRecord])
  hrOnlyRead.mockReturnValue({ data: [], error: null })
})

describe('runDocumentReminderSweep: the email cadence slots (#1996) and provider keys (#1995)', () => {
  it('both digests emailed: each claimed once and neither released', async () => {
    expect(await runDocumentReminderSweep()).toMatchObject({ scanned: 1, fired: 1, errors: 0 })
    expect(claim).toHaveBeenCalledTimes(2)
    expect(release).not.toHaveBeenCalled()
  })
  it('each slot is given back at the end of the run only when ITS digest emailed nobody', async () => {
    notifyAdmins.mockResolvedValue({ emailSent: false })
    await runDocumentReminderSweep()
    expect(release.mock.calls).toEqual([[ADMIN_SLOT]])
    release.mockClear()
    notifyAdmins.mockResolvedValue({ emailSent: true })
    notifySupervisors.mockResolvedValue({ emailSent: false })
    await runDocumentReminderSweep()
    expect(release.mock.calls).toEqual([[SUP_SLOT]])
  })
  it('a digest that threw keeps its slot (an email may already have left) and aborts the run', async () => {
    notifyAdmins.mockRejectedValue(new Error('boom'))
    await expect(runDocumentReminderSweep()).rejects.toThrow('boom')
    expect(release).not.toHaveBeenCalled()
  })
  it('nothing due: no slot is claimed, none is released', async () => {
    fetchAllRows.mockResolvedValue([])
    await runDocumentReminderSweep()
    expect(claim).not.toHaveBeenCalled()
    expect(release).not.toHaveBeenCalled()
  })
  it('passes provider key bases per day (admins) and per day and detachment (supervisors)', async () => {
    await runDocumentReminderSweep()
    expect(notifyAdmins.mock.calls[0][0].idempotencyBase).toBe('document.expiry_digest:2026-10-12')
    expect(notifySupervisors.mock.calls[0][0].idempotencyBase).toBe('document.expiry_digest:2026-10-12:d1')
  })
})

describe('runDocumentReminderSweep: what the morning summary may carry', () => {
  const paper = (id: string, expiry_date: string, key = 'nbi_clearance') =>
    ({ ...expiredRecord, id, expiry_date, document_types: { ...expiredRecord.document_types, key } })
  // Catches: a 60-day reminder, or a paper that is not a 201 file, held back from the inbox although the summary never lists it.
  it.each([
    ['expiring in 18 days', [paper('a', '2026-10-30')], 'daily-summary'],
    ['already expired', [paper('a', '2026-10-01')], 'daily-summary'],
    ['expiring in 45 days (the 60-day tier)', [paper('a', '2026-11-26')], undefined],
    ['not a 201 file', [paper('a', '2026-10-30', 'synthetic_permit')], undefined],
    ['one line inside the window and one beyond', [paper('a', '2026-10-30'), paper('b', '2026-11-26')], undefined],
  ])('a digest %s', async (_name, records, inboxVia) => {
    fetchAllRows.mockResolvedValue(records)
    await runDocumentReminderSweep()
    expect(notifySupervisors.mock.calls[0][0].inboxVia).toBe(inboxVia)
  })
})

describe('runDocumentReminderSweep: HR-only document types (20270306102000)', () => {
  const hrRecord = {
    ...expiredRecord, id: 'r2', document_type_id: 'hr-type',
    document_types: { reminder_days: [60, 30, 7], label: 'Synthetic HR paper', key: 'synthetic_hr' },
  }
  it('an HR-only line reaches the admin digest but never a supervisor digest', async () => {
    hrOnlyRead.mockReturnValue({ data: [{ id: 'hr-type' }], error: null })
    fetchAllRows.mockResolvedValue([expiredRecord, hrRecord])
    await runDocumentReminderSweep()
    expect(notifyAdmins.mock.calls[0][0].body).toContain('Synthetic HR paper')
    expect(notifySupervisors).toHaveBeenCalledTimes(1)
    expect(notifySupervisors.mock.calls[0][0].body).toContain('NBI clearance')
    expect(notifySupervisors.mock.calls[0][0].body).not.toContain('Synthetic HR paper')
  })
  it('an HR-only type past the first page of 1,000 is still kept from supervisors', async () => {
    hrOnlyRead.mockReturnValue({ data: [...Array.from({ length: 1000 }, (_, i) => ({ id: `t${i}` })), { id: 'hr-type' }], error: null })
    fetchAllRows.mockResolvedValue([hrRecord])
    await runDocumentReminderSweep()
    expect(notifySupervisors).not.toHaveBeenCalled()
  })
  it('a detachment with only HR-only lines gets no supervisor digest', async () => {
    hrOnlyRead.mockReturnValue({ data: [{ id: 'hr-type' }], error: null })
    fetchAllRows.mockResolvedValue([hrRecord])
    await runDocumentReminderSweep()
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    expect(notifySupervisors).not.toHaveBeenCalled()
  })
  // Failure caught: Settings adds the detachment's supervisors to the guard's own notice, and they are told of an HR-only paper by name.
  it('the guard\'s own notice of an HR-only paper goes to the guard only, whoever Settings adds; an existing type follows Settings', async () => {
    hrOnlyRead.mockReturnValue({ data: [{ id: 'hr-type' }], error: null })
    isKindDisabled.mockResolvedValue(false)
    resolveDispatch.mockResolvedValue({ mode: 'registry', recipientIds: ['guard-user', 'supervisor-user'] })
    const employees = { ...expiredRecord.employees, user_id: 'guard-user' }
    fetchAllRows.mockResolvedValue([{ ...expiredRecord, employees }, { ...hrRecord, employees }])
    expect(await runDocumentReminderSweep()).toMatchObject({ fired: 2, errors: 0 })
    const told = (recordId: string) => inserted.mock.calls.flatMap(([, rows]) => rows as Array<{ recipient_user_id: string; payload: { record_id: string } }>)
      .filter((x) => x.payload.record_id === recordId).map((x) => x.recipient_user_id)
    expect(told('r1')).toEqual(['guard-user', 'supervisor-user'])
    expect(told('r2')).toEqual(['guard-user'])
  })
  it('before the hr_only column exists the digests go out as before; any other failed read sends nothing', async () => {
    hrOnlyRead.mockReturnValue({ data: null, error: { code: '42703' } })
    await runDocumentReminderSweep()
    expect(notifySupervisors).toHaveBeenCalledTimes(1)
    vi.clearAllMocks()
    hrOnlyRead.mockReturnValue({ data: null, error: { code: '57014' } })
    await expect(runDocumentReminderSweep()).rejects.toMatchObject({ code: '57014' })
    expect(notifyAdmins).not.toHaveBeenCalled()
    expect(notifySupervisors).not.toHaveBeenCalled()
  })
})
