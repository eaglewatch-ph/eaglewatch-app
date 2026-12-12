import { describe, expect, it, vi } from 'vitest'
import { MAX_TICKED_LICENCES, parseLicenceListParams } from './licence-list'
import {
  groupLicenceRows, licenceDaysText, licenceExportFilename, licenceListScopeLine, licenceNotes, loadLicenceExport, parseLicenceIds,
  LICENCE_IN_REVIEW_NOTE, LICENCE_MARKER_MISSING_FLAG, LICENCE_OFF_DUTY_MARKER,
} from './licence-export'
import { DET_A, DET_B, TODAY, licenceRow, noDateRow } from './__tests__/licence-rows-fixture'

const rpcWith = (rows: ReturnType<typeof licenceRow>[]) => ({
  rpc: vi.fn(async (_fn: string, args: { p_limit: number; p_offset: number }) => ({
    data: rows.slice(args.p_offset, args.p_offset + args.p_limit).map((r) => ({
      employee_id: r.employeeId, full_name: r.fullName, guard_code: r.guardCode, status: r.status, detachment_id: r.detachmentId,
      detachment_name: r.detachmentName, licence_expiry_date: r.licenceExpiryDate,
      renewal_in_review: r.renewalInReview, submission_marker_missing: r.submissionMarkerMissing, hard_copy_state: r.hardCopyState,
      last_notice_at: r.lastNoticeAt, total_count: rows.length,
    })),
    error: null,
  })),
})

// The commander read is its own seam (lib/doc201/detachment-commanders.test.ts): these tests are about the list, scope and exports.
vi.mock('@/lib/doc201/detachment-commanders', async (orig) => ({ ...(await orig<typeof import('@/lib/doc201/detachment-commanders')>()), withDetachmentCommanders: async (_a: unknown, rows: unknown[]) => rows }))
describe('licenceNotes', () => {
  it('marker for an on-duty expired guard, plus the in-review note only beside it; the flag stands alone', () => {
    expect(licenceNotes(licenceRow(1), TODAY)).toEqual([LICENCE_OFF_DUTY_MARKER])
    expect(licenceNotes(licenceRow(1, { renewalInReview: true }), TODAY)).toEqual([LICENCE_OFF_DUTY_MARKER, LICENCE_IN_REVIEW_NOTE])
    expect(licenceNotes(licenceRow(1, { status: 'reserve', submissionMarkerMissing: true }), TODAY)).toEqual([LICENCE_MARKER_MISSING_FLAG])
  })
  it('a licence expiring today is still valid: no marker', () => {
    expect(licenceNotes(licenceRow(1, { licenceExpiryDate: TODAY }), TODAY)).toEqual([])
  })
})

describe('groupLicenceRows', () => {
  it('detachment-name order, "No detachment" last, list order kept inside a group', () => {
    const rows = [
      licenceRow(1, { detachmentId: null, detachmentName: null }),
      licenceRow(2, { detachmentId: DET_B, detachmentName: 'Bravo Site' }),
      licenceRow(3),
      licenceRow(4, { detachmentId: DET_B, detachmentName: 'Bravo Site' }),
    ]
    const g = groupLicenceRows(rows)
    expect(g.map((x) => x.detachmentName)).toEqual(['Alpha Site', 'Bravo Site', 'No detachment'])
    expect(g[1].rows.map((r) => r.fullName)).toEqual(['Guard, Test 2', 'Guard, Test 4'])
  })
})

describe('parseLicenceIds', () => {
  const id = DET_A
  it('absent = every row; a list is de-duplicated and lower-cased', () => {
    expect(parseLicenceIds(null)).toEqual({ ok: true, ids: null })
    expect(parseLicenceIds(`${id},${id.toUpperCase()}`)).toEqual({ ok: true, ids: [id] })
  })
  it('present but empty or malformed is refused, never a silent widen', () => {
    for (const raw of ['', 'nope', `${id},oops`]) expect(parseLicenceIds(raw)).toMatchObject({ ok: false })
  })
  it('over the cap is refused', () => {
    const many = Array.from({ length: MAX_TICKED_LICENCES + 1 }, (_, i) => licenceRow(i + 1).employeeId).join(',')
    expect(parseLicenceIds(many)).toMatchObject({ ok: false, error: expect.stringContaining(String(MAX_TICKED_LICENCES)) })
  })
})

describe('licenceListScopeLine (built from parsed filters only)', () => {
  const line = (sp: Record<string, string>) => licenceListScopeLine(parseLicenceListParams(sp, TODAY))
  it('names the month, the current month from today, expired, a window and the extras', () => {
    expect(line({ month: '2026-12' })).toBe('Licences expiring in December 2026')
    expect(line({ month: '2026-11', from: TODAY })).toContain('Licences expiring in November 2026 (from Nov 14, 2026)')
    expect(line({ window: 'expired' })).toBe('Expired licences')
    expect(line({ window: '30' })).toBe('Licences expiring Nov 14, 2026 to Dec 14, 2026')
    expect(line({ pending: '1', q: 'cruz' })).toBe('All licences · renewals in review included · name search applied')
  })
  it('never echoes a free-text param', () => {
    expect(line({ q: 'SECRET-TITLE-TEXT', title: 'SECRET-TITLE-TEXT' })).not.toContain('SECRET')
  })
})

describe('loadLicenceExport', () => {
  const rows = Array.from({ length: 5 }, (_, i) => licenceRow(i + 1))
  it('without ids every filtered row, however many pages', async () => {
    const many = Array.from({ length: 2350 }, (_, i) => licenceRow(i + 1))
    const admin = rpcWith(many)
    const res = await loadLicenceExport(new URLSearchParams(), admin, TODAY, { all: true })
    expect(res.ok && res.data.rows).toHaveLength(2350)
    expect(admin.rpc).toHaveBeenCalledTimes(3)
  })
  it('ids are intersected with the filtered population: ones outside it are ignored', async () => {
    const outside = licenceRow(99).employeeId
    const qs = new URLSearchParams({ ids: [rows[1].employeeId, outside].join(',') })
    const res = await loadLicenceExport(qs, rpcWith(rows), TODAY, { all: true })
    expect(res.ok && res.data.rows.map((r) => r.employeeId)).toEqual([rows[1].employeeId])
    expect(res.ok && res.data.ticked).toBe(1)
  })
  it('a bad ids is a 400 and the database is never read', async () => {
    const admin = rpcWith(rows)
    expect(await loadLicenceExport(new URLSearchParams({ ids: 'x' }), admin, TODAY, { all: true })).toMatchObject({ ok: false, status: 400 })
    expect(admin.rpc).not.toHaveBeenCalled()
  })
  it('an empty scope reads nothing', async () => {
    const admin = rpcWith(rows)
    const res = await loadLicenceExport(new URLSearchParams(), admin, TODAY, { all: false, detachmentIds: [] })
    expect(res.ok && res.data.rows).toEqual([])
    expect(admin.rpc).not.toHaveBeenCalled()
  })
})

describe('licenceExportFilename', () => {
  it('marks a ticked download', () => {
    expect(licenceExportFilename({ ticked: null, today: TODAY }, 'pdf')).toBe('201-licences-2026-11-14.pdf')
    expect(licenceExportFilename({ ticked: 3, today: TODAY }, 'xlsx')).toBe('201-licences-ticked3-2026-11-14.xlsx')
  })
})

describe('the no-licence-date list in the exports', () => {
  it('scope line names the population; the extras still append', () => {
    const line = (sp: Record<string, string>) => licenceListScopeLine(parseLicenceListParams(sp, TODAY))
    expect(line({ window: 'nodate' })).toBe('Guards with no licence date')
    expect(line({ window: 'nodate', month: '2026-12', pending: '1', q: 'cruz' })).toBe('Guards with no licence date · renewals in review included · name search applied')
  })
  it('a null date: no off-duty marker (and so no in-review note), the flag still shows, days text is blank', () => {
    expect(licenceNotes(noDateRow(1), TODAY)).toEqual([])
    expect(licenceNotes(noDateRow(1, { renewalInReview: true }), TODAY)).toEqual([])
    expect(licenceNotes(noDateRow(1, { submissionMarkerMissing: true }), TODAY)).toEqual([LICENCE_MARKER_MISSING_FLAG])
    expect(licenceDaysText(null, TODAY)).toBe('')
    expect(licenceDaysText('2026-11-13', TODAY)).toBe('1 day ago')
  })
  it('grouping does not need a date', () => {
    expect(groupLicenceRows([noDateRow(1), noDateRow(2, { detachmentId: null, detachmentName: null })]).map((g) => g.detachmentName)).toEqual(['Alpha Site', 'No detachment'])
  })
  it('reads the no-date list (window=nodate rides the URL) and intersects ticked ids with it', async () => {
    const rows = [noDateRow(1), noDateRow(2), noDateRow(3)]
    const admin = rpcWith(rows)
    const qs = new URLSearchParams({ window: 'nodate', ids: [rows[2].employeeId, licenceRow(99).employeeId].join(',') })
    const res = await loadLicenceExport(qs, admin, TODAY, { all: true })
    expect(res.ok && res.data.rows.map((r) => r.employeeId)).toEqual([rows[2].employeeId])
    expect(res.ok && res.data).toMatchObject({ noDate: true, ticked: 1, scopeLine: 'Guards with no licence date' })
    expect(admin.rpc).toHaveBeenCalledWith('doc201_licence_no_date_rows', expect.any(Object))
  })
  it('a calendar export is not a no-date export', async () => {
    const res = await loadLicenceExport(new URLSearchParams({ window: 'expired' }), rpcWith([licenceRow(1)]), TODAY, { all: true })
    expect(res.ok && res.data.noDate).toBe(false)
  })
  it('the filename gets a -no-date suffix before the ticked marker', () => {
    expect(licenceExportFilename({ ticked: null, today: TODAY, noDate: true }, 'pdf')).toBe('201-licences-no-date-2026-11-14.pdf')
    expect(licenceExportFilename({ ticked: 3, today: TODAY, noDate: true }, 'xlsx')).toBe('201-licences-no-date-ticked3-2026-11-14.xlsx')
    expect(licenceExportFilename({ ticked: null, today: TODAY, noDate: false }, 'pdf')).toBe('201-licences-2026-11-14.pdf')
  })
})
