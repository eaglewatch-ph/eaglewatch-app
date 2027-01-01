import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { makeFakeAdmin, hasCall, callArgs, type Call } from './fake-admin'
import { DOC201_DOC_KEYS } from '@/lib/doc201/types'

const mocks = vi.hoisted(() => ({
  admin: { current: null as any },
  parseWorkbook: vi.fn(),
  audit: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'u1' } })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_name: unknown, fn: (user: unknown, ...a: any[]) => unknown) => (...a: any[]) => fn({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.admin.current }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: mocks.audit }))
vi.mock('@/lib/doc201/parse', () => ({ parseDoc201Workbook: mocks.parseWorkbook }))
vi.mock('../unfinished', async (orig) => ({ ...(await orig<typeof import('../unfinished')>()), unfinishedImportBlock: vi.fn(async () => null) }))

import { parseDoc201Import } from '../actions'

// Today is 2026-11-11 (PHT). The upload action must apply the same "not in the
// future" bound the manual as-of edit does to the date parsed from the filename.
const NOW = new Date('2026-11-11T04:00:00.000Z')
const READ_FAILED = 'Could not read the guards and papers on file. Nothing has been saved \u2014 please try again.'

type Answer = { data?: unknown; error?: unknown }
// A table function that returns nothing for a query leaves it to the default answer.
function world(trackerError?: unknown, tables: Record<string, Answer | ((calls: Call[]) => Answer | undefined)> = {}) {
  const fake = makeFakeAdmin((table, calls: Call[]) => {
    const answer = tables[table]
    const own = typeof answer === 'function' ? answer(calls) : answer
    if (own) return own
    if (table === 'document_types' && hasCall(calls, 'in')) {
      return { data: DOC201_DOC_KEYS.map((key) => ({ id: `t-${key}`, key, reminder_days: null })) }
    }
    if (table === 'document_types') return { data: { id: 't-lesc' } }
    if (table === 'doc201_import_batches' && hasCall(calls, 'insert')) return { data: { id: 'p1' } }
    if (table === 'doc201_tracker_dates' && trackerError) return { error: trackerError }
    return { data: [] }
  })
  mocks.admin.current = fake.admin
  return fake
}

async function upload(name: string) {
  const fd = new FormData()
  fd.set('file', new File([new Uint8Array([1])], name))
  fd.set('source', 'old_system')
  const res = await parseDoc201Import(fd)
  return res
}

const staged = (chains: Array<{ table: string; calls: Call[] }>) =>
  callArgs(chains.find((c) => c.table === 'doc201_import_batches' && hasCall(c.calls, 'insert'))!.calls, 'insert')![0] as any

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  mocks.parseWorkbook.mockReturnValue({ rows: [], totalRows: 0, absentOptionalColumns: [], ignoredDateColumns: [] })
  mocks.audit.mockResolvedValue(undefined)
})
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })

describe('parseDoc201Import — filename date upper bound', () => {
  it('drops a future filename date (swapped day/month): stores null and reports it for the preview notice', async () => {
    const { chains } = world()
    const res = await upload('guard_masterlist_201expiration_20261211.xls')
    expect(res).toMatchObject({ ok: true, preview: { fileDate: null, ignoredFutureFileDate: '2026-12-11' } })
    const row = staged(chains)
    expect(row.file_date).toBeNull()
    expect(row.parsed_payload.fileDate).toBeNull()
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'doc201_import.preview',
      metadata: expect.objectContaining({ ignoredFutureFileDate: '2026-12-11' }),
    }))
  })

  it("keeps today's filename date", async () => {
    const { chains } = world()
    const res = await upload('guard_masterlist_201expiration_20261111.xls')
    expect(res).toMatchObject({ ok: true, preview: { fileDate: '2026-11-11', ignoredFutureFileDate: null } })
    expect(staged(chains).file_date).toBe('2026-11-11')
  })

  it('keeps a past filename date', async () => {
    const { chains } = world()
    const res = await upload('guard_masterlist_201expiration_20261028.xls')
    expect(res).toMatchObject({ ok: true, preview: { fileDate: '2026-10-28', ignoredFutureFileDate: null } })
    expect(staged(chains).file_date).toBe('2026-10-28')
  })

  it('an impossible calendar day in the filename: no stored date, no future reason, the digits reported as invalidFileDate (preview + audit)', async () => {
    for (const [name, text] of [['list_20260931.xls', '2026-09-31'], ['list_20261131.xls', '2026-11-31']]) {
      const { chains } = world()
      mocks.audit.mockClear()
      const res = await upload(name)
      expect(res).toMatchObject({ ok: true, preview: { fileDate: null, ignoredFutureFileDate: null, invalidFileDate: text } })
      expect(staged(chains).file_date).toBeNull()
      expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
        action: 'doc201_import.preview',
        metadata: expect.objectContaining({ invalidFileDate: text, ignoredFutureFileDate: null }),
      }))
    }
  })

  it('invalidFileDate is null for a real date, a future date and a name with no date', async () => {
    for (const name of ['list_20261028.xls', 'list_20261211.xls', 'masterlist.xls', 'list_20261350.xls']) {
      world()
      const res = await upload(name)
      expect(res).toMatchObject({ ok: true, preview: { invalidFileDate: null } })
    }
  })

  it('a filename with no date is unchanged: null, and no future-date reason', async () => {
    const { chains } = world()
    const res = await upload('masterlist.xls')
    expect(res).toMatchObject({ ok: true, preview: { fileDate: null, ignoredFutureFileDate: null, invalidFileDate: null } })
    expect(staged(chains).file_date).toBeNull()
  })
})

describe('parseDoc201Import — where the file is from', () => {
  const uploadFrom = (source: string | Blob | null) => {
    const fd = new FormData()
    fd.set('file', new File([new Uint8Array([1])], 'list_20261028.xls'))
    if (source !== null) fd.set('source', source)
    return parseDoc201Import(fd)
  }

  // Failure caught: an old-system file is previewed with nothing protected because the read failed.
  it('a failed read of the tracker dates saves nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { chains } = world({ message: 'down' })
    expect(await uploadFrom('old_system')).toEqual({ error: expect.stringContaining('Nothing has been saved') })
    expect(chains.some((c) => c.table === 'doc201_import_batches' && hasCall(c.calls, 'insert'))).toBe(false)
  })

  // Failure caught: the choice is not stored, or an upload with no choice is staged as the old system,
  // so a tracker-sheet file lands unprotected.
  it('stores the chosen source, and refuses a missing or unknown one without staging anything', async () => {
    for (const source of ['tracker_sheet', 'old_system']) {
      const { chains } = world()
      expect(await uploadFrom(source)).toMatchObject({ ok: true, preview: { source } })
      expect(staged(chains).source).toBe(source)
    }
    for (const sent of [null, '', 'other', new File([], 'tracker_sheet')]) {
      const { chains } = world()
      expect(await uploadFrom(sent)).toEqual({ error: 'Choose where this file is from: HR\'s old system or HR\'s tracker sheet. Nothing has been saved.' })
      expect(chains.some((c) => c.table === 'doc201_import_batches' && hasCall(c.calls, 'insert'))).toBe(false)
    }
  })
})

describe('parseDoc201Import — approved renewals', () => {
  const GUARD = { id: 'e1', guard_code: 'SYN-001', full_name: 'Prueba, Synthetic', status: 'active', license_expiry_date: null }
  const expiries = { ...Object.fromEntries(DOC201_DOC_KEYS.map((key) => [key, null])), nbi_clearance: '2026-12-01' }
  const row = { rowIndex: 1, guardCode: 'SYN-001', name: 'Prueba, Synthetic', fileStatus: null, detachmentName: null, expiries, licenseExpiry: null }
  // HR approved a date other than the one the guard proposed, and the record holds the approved one.
  const approval = {
    id: 's1', employee_id: 'e1', document_type_id: 't-nbi_clearance', status: 'approved',
    proposed_expiry: '2027-03-01', approved_expiry: '2027-06-30', decided_at: '2026-10-01T00:00:00+00:00', updated_at: '2026-10-01T00:00:00+00:00',
  }
  const tables = (renewals: Answer | ((calls: Call[]) => Answer)) => ({
    employees: { data: [GUARD] },
    employee_document_records: { data: [{ employee_id: 'e1', document_type_id: 't-nbi_clearance', expiry_date: '2027-06-30' }] },
    doc201_renewal_submissions: renewals,
  })

  // Failure caught: the proposed date is compared, so an older file date is written over the date HR corrected on approval.
  it('lists an older file date as a renewal conflict, not a write, when the approval carried a corrected date', async () => {
    mocks.parseWorkbook.mockReturnValue({ rows: [row], totalRows: 1, absentOptionalColumns: [], ignoredDateColumns: [] })
    world(undefined, tables({ data: [approval] }))
    expect(await upload('list_20261028.xls')).toMatchObject({
      ok: true,
      preview: { stats: { recordsUpdated: 0, renewalConflicts: 1 }, renewalConflicts: [{ existing: '2027-06-30', incoming: '2026-12-01' }] },
    })
  })

  // Failure caught: the renewals are read before the record, so an approval finishing in between is missed and the preview lists
  // the older file date as an update of the date HR just corrected.
  it('lists a conflict when an approval lands while the current records are read', async () => {
    mocks.parseWorkbook.mockReturnValue({ rows: [row], totalRows: 1, absentOptionalColumns: [], ignoredDateColumns: [] })
    let landed = false
    world(undefined, {
      ...tables(() => ({ data: [landed ? approval : { ...approval, status: 'pending', approved_expiry: null, decided_at: null }] })),
      employee_document_records: () => {
        landed = true
        return { data: [{ employee_id: 'e1', document_type_id: 't-nbi_clearance', expiry_date: '2027-06-30' }] }
      },
    })
    expect(await upload('list_20261028.xls')).toMatchObject({
      ok: true,
      preview: { stats: { recordsUpdated: 0, renewalConflicts: 1 }, renewalConflicts: [{ existing: '2027-06-30', incoming: '2026-12-01' }] },
    })
  })

  // Failure caught: a second approval lands after the record was read, so the newest approval no longer matches that older read and
  // the preview lists the file's older date as an update instead of a renewal conflict.
  it('lists a conflict when a second approval lands right after the current records are read', async () => {
    mocks.parseWorkbook.mockReturnValue({ rows: [row], totalRows: 1, absentOptionalColumns: [], ignoredDateColumns: [] })
    const second = { ...approval, id: 's2', approved_expiry: '2028-06-30', decided_at: '2026-11-11T03:59:00+00:00' }
    let landed = false
    world(undefined, {
      ...tables(() => ({ data: landed ? [approval, second] : [approval] })),
      employee_document_records: () => {
        const expiry_date = landed ? '2028-06-30' : '2027-06-30'
        landed = true
        return { data: [{ employee_id: 'e1', document_type_id: 't-nbi_clearance', expiry_date }] }
      },
    })
    expect(await upload('list_20261028.xls')).toMatchObject({
      ok: true,
      preview: { stats: { recordsUpdated: 0, renewalConflicts: 1 }, renewalConflicts: [{ existing: '2028-06-30', incoming: '2026-12-01' }] },
    })
  })

  // Failure caught: an approval still being applied (approved, its claim not cleared) hides the date the record holds, so an older
  // file date overwrites it, and a claim that reverts leaves the corrected date lost.
  it('keeps protecting the applied date while a later approval is still being applied', async () => {
    mocks.parseWorkbook.mockReturnValue({ rows: [row], totalRows: 1, absentOptionalColumns: [], ignoredDateColumns: [] })
    const claimed = { ...approval, id: 's2', approved_expiry: '2027-09-30', decided_at: '2026-11-01T00:00:00+00:00', claim_id: 'c1' }
    const { chains } = world(undefined, tables({ data: [{ ...approval, claim_id: null }, claimed] }))
    expect(await upload('list_20261028.xls')).toMatchObject({
      ok: true,
      preview: { stats: { recordsUpdated: 0, renewalConflicts: 1 }, renewalConflicts: [{ existing: '2027-06-30' }] },
    })
    expect(callArgs(chains.find((c) => c.table === 'doc201_renewal_submissions')!.calls, 'select')![0]).toContain('claim_id')
  })

  // Failure caught: a row leaves the set (a pending renewal withdrawn) between two pages, offset paging skips the approval, and
  // the older file date is written over it with no error.
  it('still finds the approval when a row leaves the set between two pages', async () => {
    mocks.parseWorkbook.mockReturnValue({ rows: [row], totalRows: 1, absentOptionalColumns: [], ignoredDateColumns: [] })
    const others = Array.from({ length: 1000 }, (_, n) => ({
      ...approval, id: `a${String(n).padStart(4, '0')}`, employee_id: `other-${n}`, status: 'pending',
    }))
    const all = [...others, approval]
    world(undefined, tables((calls) => {
      const from = (callArgs(calls, 'range')?.[0] as number | undefined) ?? 0
      const after = (callArgs(calls, 'or')?.[0] as string | undefined)?.split('"')[1]
      // the first row is gone by the second read
      const now = from || after ? all.slice(1) : all
      return { data: (after ? now.filter((r) => r.id > after) : now.slice(from)).slice(0, 1000) }
    }))
    expect(await upload('list_20261028.xls')).toMatchObject({ ok: true, preview: { stats: { recordsUpdated: 0, renewalConflicts: 1 } } })
  })

  // Failure caught: the read fails, no approval is known, and the import previews (then writes) with the protection off.
  it('a failed read of the renewals saves nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.parseWorkbook.mockReturnValue({ rows: [row], totalRows: 1, absentOptionalColumns: [], ignoredDateColumns: [] })
    const { chains } = world(undefined, tables({ error: { message: 'down' } }))
    expect(await upload('list_20261028.xls')).toEqual({ error: expect.stringContaining('Nothing has been saved') })
    expect(chains.some((c) => c.table === 'doc201_import_batches' && hasCall(c.calls, 'insert'))).toBe(false)
  })

  // Failure caught (#818): the re-read after an approval fails, becomes "no papers", and the ones on file are staged as new.
  it('stops when the current records cannot be read again after an approval landed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.parseWorkbook.mockReturnValue({ rows: [row], totalRows: 1, absentOptionalColumns: [], ignoredDateColumns: [] })
    let reads = 0
    const { chains } = world(undefined, {
      ...tables(() => ({ data: reads ? [approval] : [] })),
      employee_document_records: () => (reads++ ? { error: { message: 'down' } } : { data: [] }),
    })
    expect(await upload('list_20261028.xls')).toEqual({ error: READ_FAILED })
    expect(reads).toBe(2)
    expect(chains.some((c) => c.table === 'doc201_import_batches' && hasCall(c.calls, 'insert'))).toBe(false)
  })
})

describe('parseDoc201Import — a failed read stops the preview', () => {
  const selects = (columns: string) => (calls: Call[]) => callArgs(calls, 'select')?.[0] === columns

  // Failure caught: the read degrades to "nothing there" and the preview is staged from it (every row unmatched, the licence
  // column skipped, the newly expired count or the same-date warning wrong), or it throws an uncaught "missing key".
  it.each<[string, string, (calls: Call[]) => boolean]>([
    ['employees', 'employees', () => true],
    ['document types', 'document_types', (calls) => hasCall(calls, 'in')],
    ['licence type', 'document_types', (calls) => !hasCall(calls, 'in')],
    ['previous import date', 'doc201_import_batches', selects('file_date, imported_at')],
    ['committed imports', 'doc201_import_batches', selects('file_date, imported_at, source_filename')],
  ])('%s', async (_what, table, isTheRead) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { chains } = world(undefined, { [table]: (calls) => (isTheRead(calls) ? { error: { message: 'down' } } : undefined) })
    expect(await upload('list_20261028.xls')).toEqual({ error: READ_FAILED })
    expect(chains.some((c) => c.table === 'doc201_import_batches' && hasCall(c.calls, 'insert'))).toBe(false)
  })
})
