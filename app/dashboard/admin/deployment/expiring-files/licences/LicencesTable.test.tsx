import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, within, fireEvent } from '@testing-library/react'

// The Licences tab table (spec 5.2 / 5.7): the should-be-off-duty marker, the in-review note, the marker-missing flag, the empty states,
// row selection feeding the Download links, and the server-side sort / filter writes.
const h = vi.hoisted(() => ({ search: '', write: vi.fn(), buttons: [] as Array<{ label: string; href: string; disabled: boolean; title: string }> }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(h.search),
}))
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({
    writeParams: h.write,
    hrefWith: (fn: (sp: URLSearchParams) => void) => { const sp = new URLSearchParams(h.search); fn(sp); return `/x?${sp.toString()}` },
  }),
}))
vi.mock('../ChasePackButton', () => ({
  default: (p: { label: string; href: string; disabled?: boolean; title: string }) => {
    h.buttons.push({ label: p.label, href: p.href, disabled: !!p.disabled, title: p.title })
    return <button type="button" disabled={p.disabled} data-href={p.href} title={p.title}>{p.label}</button>
  },
}))
vi.mock('@/components/admin/queue-page/PaginationFooter', () => ({ default: () => <div>pagination</div> }))
// The renewal dialog is stubbed: it renders its target, and its button runs onClose then onSubmitted, the order the real dialog uses on success.
vi.mock('@/components/doc201/RenewalSubmitDialog', () => ({
  default: (p: { target: { guardId: string } | null; onClose: () => void; onSubmitted?: () => void }) => (
    p.target ? <button type="button" onClick={() => { p.onClose(); p.onSubmitted?.() }}>Submit renewal for {p.target.guardId}</button> : null
  ),
}))

vi.mock('./actions', () => ({ notifyLicencesNow: vi.fn(), listedLicenceIds: vi.fn(async () => ({ ok: true, data: [] })) }))
vi.mock('@/app/dashboard/supervisors-portal/expiring-files/licences/actions', () => ({ notifyLicencesNow: vi.fn(), listedLicenceIds: vi.fn(async () => ({ ok: true, data: [] })) }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn(), noteServerReached: () => false }))

import LicencesTable from './LicencesTable'
import type { LicenceListParams, LicenceRow } from '@/lib/doc201/licence-list'

const TODAY = '2026-11-14'
const PARAMS: LicenceListParams = { noDate: false, from: null, to: null, expiredOnly: false, includePending: false, detachmentId: null, q: null, sort: 'expiry:asc', page: 1, perPage: 25 }

function row(over: Partial<LicenceRow> = {}): LicenceRow {
  return {
    employeeId: 'e1', fullName: 'Ana Reyes', guardCode: 'G-001', status: 'on_duty', detachmentId: 'd1', detachmentName: 'Alpha Mall',
    commanderName: 'Sup One', licenceExpiryDate: '2026-11-01', renewalInReview: false, submissionMarkerMissing: false,
    hardCopyState: 'received', lastNoticeAt: null, ...over,
  }
}

function renderTable(rows: LicenceRow[], params: Partial<LicenceListParams> = {}, total = rows.length) {
  return render(
    <LicencesTable rows={rows} total={total} today={TODAY} params={{ ...PARAMS, ...params }}
      downloadBase="/dashboard/admin/deployment/expiring-files/licences" profileBase="/profile" />,
  )
}

beforeEach(() => { h.search = ''; h.buttons = []; h.write.mockClear() })
afterEach(() => cleanup())

describe('LicencesTable rows', () => {
  it('shows the should-be-off-duty marker for an expired on-duty guard and not for one expiring today or a reserve', () => {
    renderTable([
      row({ employeeId: 'a', fullName: 'Expired Eddie' }),
      row({ employeeId: 'b', fullName: 'Today Tina', licenceExpiryDate: TODAY }),
      row({ employeeId: 'c', fullName: 'Reserve Rita', status: 'reserve' }),
    ])
    const rows = screen.getAllByRole('row').slice(1)
    expect(within(rows[0]).getByText('Expired — should be off duty')).toBeTruthy()
    expect(within(rows[1]).queryByText('Expired — should be off duty')).toBeNull()
    expect(within(rows[2]).queryByText('Expired — should be off duty')).toBeNull()
  })

  it('a renewal in review keeps the marker and adds the waiting-for-HR note', () => {
    renderTable([row({ renewalInReview: true })])
    expect(screen.getByText('Expired — should be off duty')).toBeTruthy()
    expect(screen.getByText('renewal in review — waiting for HR approval')).toBeTruthy()
  })

  it('a renewal in review on a guard who is not on duty shows the chip but not the waiting note', () => {
    renderTable([row({ renewalInReview: true, status: 'reserve' })])
    expect(screen.getByText('Renewal in review')).toBeTruthy()
    expect(screen.queryByText('renewal in review — waiting for HR approval')).toBeNull()
  })

  it('flags a pending submission whose marker is missing', () => {
    renderTable([row({ submissionMarkerMissing: true })])
    expect(screen.getByText('Submission pending — marker missing')).toBeTruthy()
  })

  it('shows a dash for a guard with no detachment and links the guard to the profile', () => {
    renderTable([row({ detachmentId: null, detachmentName: null, commanderName: null })])
    const cells = within(screen.getAllByRole('row')[1]).getAllByRole('cell')
    expect(cells.some((c) => c.textContent === '—')).toBe(true)
    expect(screen.getByRole('link', { name: 'Ana Reyes' }).getAttribute('href')).toBe('/profile/e1')
  })

  // Catches: the column still saying Supervisor / listing every supervisor, an empty commander shown as a dash, or a sort button on a column the licence RPC cannot sort.
  it('Detachment Commander column: the commander name, "No commander set" when none, and not sortable', () => {
    renderTable([row({ commanderName: 'Cmdr Santos' }), row({ employeeId: 'e2', fullName: 'Ben Cruz', commanderName: null })])
    expect(screen.getByRole('columnheader', { name: 'Detachment Commander' }).querySelector('button')).toBeNull()
    expect(screen.queryByRole('columnheader', { name: 'Supervisor' })).toBeNull()
    expect(screen.getByText('Cmdr Santos')).toBeTruthy()
    expect(screen.getByText('No commander set')).toBeTruthy()
  })

  // Catches: the LESP list drifting from All records' column order (Employee, Status, Detachment) for the columns they share.
  it('shared columns come in All records order: Guard, Status, Detachment, then Code and the licence columns', () => {
    renderTable([row({})])
    const heads = screen.getAllByRole('columnheader').map((h) => h.textContent?.trim())
    expect(heads.slice(1, 7)).toEqual(['Guard', 'Status', 'Detachment', 'Code', 'Detachment Commander', 'Licence expiry'])
  })

  it('hard copy: received, and No hard copy for missing and stale', () => {
    renderTable([
      row({ employeeId: 'a', hardCopyState: 'received' }),
      row({ employeeId: 'b', hardCopyState: 'missing' }),
      row({ employeeId: 'c', hardCopyState: 'stale' }),
    ])
    expect(screen.getAllByText('No hard copy')).toHaveLength(2)
    expect(screen.getAllByText('Hard copy received')).toHaveLength(1)
  })

  it('always shows the Last notice column: a dash when never noticed, the PHT date and time otherwise', () => {
    const { unmount } = renderTable([row()])
    expect(screen.getByRole('columnheader', { name: 'Last notice' })).toBeTruthy()
    expect(within(screen.getAllByRole('row')[1]).getAllByText('—').length).toBeGreaterThan(0)
    unmount()
    renderTable([row({ lastNoticeAt: '2026-11-10T01:00:00Z' })])
    expect(screen.getByRole('columnheader', { name: 'Last notice' })).toBeTruthy()
    expect(screen.getByText('Nov 10, 2026, 9:00 AM')).toBeTruthy()
  })
})

describe('LicencesTable empty states', () => {
  it('a month with no rows says so (not an error)', () => {
    h.search = 'tab=licences&month=2026-12'
    renderTable([], { from: '2026-12-01', to: '2026-12-31' })
    expect(screen.getByText('No licences expire in December 2026')).toBeTruthy()
  })
  it('Overdue with no rows', () => {
    h.search = 'tab=licences&window=expired'
    renderTable([], { expiredOnly: true })
    expect(screen.getByText('No expired licences')).toBeTruthy()
  })
  it('the download controls are disabled with no rows', () => {
    renderTable([])
    expect(h.buttons.length).toBe(2)
    expect(h.buttons.every((b) => b.disabled)).toBe(true)
  })
})

describe('LicencesTable downloads and selection', () => {
  it('Download links carry the list filters (not the page) and every filtered row when nothing is ticked', () => {
    h.search = 'tab=licences&month=2026-12&pending=0&sort=name%3Aasc&page=3&per_page=50'
    renderTable([row()], { from: '2026-12-01', to: '2026-12-31' }, 120)
    const pdf = h.buttons.find((b) => b.label === 'Download PDF')!
    const xlsx = h.buttons.find((b) => b.label === 'Download Excel')!
    expect(pdf.href.startsWith('/dashboard/admin/deployment/expiring-files/licences/pdf?')).toBe(true)
    expect(xlsx.href.startsWith('/dashboard/admin/deployment/expiring-files/licences/xlsx?')).toBe(true)
    const q = new URLSearchParams(pdf.href.split('?')[1])
    expect(q.get('month')).toBe('2026-12')
    expect(q.get('pending')).toBe('0')
    expect(q.get('sort')).toBe('name:asc')
    expect(q.get('page')).toBeNull()
    expect(q.get('per_page')).toBeNull()
    expect(q.get('tab')).toBeNull()
    expect(q.get('ids')).toBeNull()
    expect(pdf.title).toContain('all 120')
  })

  it('ticking rows adds their ids and the bar counts them; Clear drops them', () => {
    renderTable([row({ employeeId: 'a', fullName: 'Ana' }), row({ employeeId: 'b', fullName: 'Ben' })])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Ana' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Ben' }))
    expect(screen.getByRole('status').textContent).toContain('2 selected')
    const pdf = h.buttons.filter((b) => b.label === 'Download PDF').at(-1)!
    expect(new URLSearchParams(pdf.href.split('?')[1]).get('ids')).toBe('a,b')
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('the header checkbox ticks every row on the page', () => {
    renderTable([row({ employeeId: 'a', fullName: 'Ana' }), row({ employeeId: 'b', fullName: 'Ben' })])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all rows on this page' }))
    expect(screen.getByRole('status').textContent).toContain('2 selected')
  })

  // The ids travel in a GET URL (~39 bytes each encoded): the cap keeps it far under the 14 KB URL / 16 KB header limits.
  const uuidRows = (n: number) => Array.from({ length: n }, (_, i) => row({ employeeId: `${String(i).padStart(8, '0')}-aaaa-4bbb-8ccc-dddddddddddd`, fullName: `G ${i}` }))

  it('more than 200 ticked disables the downloads', () => {
    renderTable(uuidRows(201))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all rows on this page' }))
    const pdf = h.buttons.filter((b) => b.label === 'Download PDF').at(-1)!
    expect(pdf.disabled).toBe(true)
    expect(pdf.title).toContain('200')
    expect(pdf.title).toContain('201 ticked')
  })

  it('exactly 200 ticked still downloads, and the URL stays well under the server limits', () => {
    h.search = 'tab=licences&month=2026-12&pending=1&sort=name%3Aasc&q=alpha'
    renderTable(uuidRows(200))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all rows on this page' }))
    const pdf = h.buttons.filter((b) => b.label === 'Download PDF').at(-1)!
    expect(pdf.disabled).toBe(false)
    expect(pdf.href.length).toBeLessThan(9000)
  })
})

describe('LicencesTable selection vs filter changes', () => {
  const two = [row({ employeeId: 'a', fullName: 'Ana' }), row({ employeeId: 'b', fullName: 'Ben' })]
  const element = () => (
    <LicencesTable rows={two} total={2} today={TODAY} params={PARAMS}
      downloadBase="/dashboard/admin/deployment/expiring-files/licences" profileBase="/profile" />
  )

  it.each([
    ['window', 'tab=licences&window=30'],
    ['month', 'tab=licences&month=2026-12'],
    ['from', 'tab=licences&from=2026-12-05'],
    ['pending', 'tab=licences&pending=1'],
    ['detachment', 'tab=licences&detachment=d1'],
    ['q', 'tab=licences&q=ana'],
  ])('a changed %s filter clears the ticks, so the bar never counts guards the download would drop', (_k, next) => {
    h.search = 'tab=licences'
    const { rerender } = render(element())
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Ana' }))
    expect(screen.getByRole('status').textContent).toContain('1 selected')
    h.search = next
    rerender(element())
    expect(screen.queryByRole('status')).toBeNull()
    const pdf = h.buttons.filter((b) => b.label === 'Download PDF').at(-1)!
    expect(new URLSearchParams(pdf.href.split('?')[1]).get('ids')).toBeNull()
  })

  it('a sort change keeps the ticks (sort orders the list, never changes which guards the download holds) and the export still carries it', () => {
    h.search = 'tab=licences'
    const { rerender } = render(element())
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Ana' }))
    h.search = 'tab=licences&sort=name%3Adesc'
    rerender(element())
    expect(screen.getByRole('status').textContent).toContain('1 selected')
    const q = new URLSearchParams(h.buttons.filter((b) => b.label === 'Download PDF').at(-1)!.href.split('?')[1])
    expect(q.get('ids')).toBe('a')
    expect(q.get('sort')).toBe('name:desc')
  })

  it('a page or per_page change keeps the ticks (cross-page selection)', () => {
    h.search = 'tab=licences&window=30'
    const { rerender } = render(element())
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Ana' }))
    h.search = 'tab=licences&window=30&page=2'
    rerender(element())
    h.search = 'tab=licences&window=30&page=2&per_page=50'
    rerender(element())
    expect(screen.getByRole('status').textContent).toContain('1 selected')
  })

  it('the portal scope params it carries also clear the ticks', () => {
    h.search = 'det=d1'
    const el = () => (
      <LicencesTable rows={two} total={2} today={TODAY} params={PARAMS} carryParams={['det', 'dets']}
        downloadBase="/dashboard/supervisors-portal/expiring-files/licences" profileBase="/profile" />
    )
    const { rerender } = render(el())
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Ana' }))
    h.search = 'det=d2'
    rerender(el())
    expect(screen.queryByRole('status')).toBeNull()
  })
})

describe('LicencesTable filing a renewal for a ticked guard', () => {
  it('unticks only that guard once the submission succeeds, so the bar and the download ids drop it', () => {
    render(
      <LicencesTable rows={[row({ employeeId: 'a', fullName: 'Ana' }), row({ employeeId: 'b', fullName: 'Ben' })]} total={2} today={TODAY} params={PARAMS} fileRenewal
        downloadBase="/dashboard/supervisors-portal/expiring-files/licences" profileBase="/profile" />,
    )
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Ana' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Ben' }))
    expect(screen.getByRole('status').textContent).toContain('2 selected')
    fireEvent.click(screen.getAllByRole('button', { name: 'File renewed licence photo' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Submit renewal for a' }))
    expect(screen.getByRole('status').textContent).toContain('1 selected')
    const pdf = h.buttons.filter((b) => b.label === 'Download PDF').at(-1)!
    expect(new URLSearchParams(pdf.href.split('?')[1]).get('ids')).toBe('b')
  })

  it('keeps the filed guard ticked when renewals in review are listed, since the guard stays in the list', () => {
    h.search = 'pending=1'
    render(
      <LicencesTable rows={[row({ employeeId: 'a', fullName: 'Ana' }), row({ employeeId: 'b', fullName: 'Ben' })]} total={2} today={TODAY} params={{ ...PARAMS, includePending: true }} fileRenewal
        downloadBase="/dashboard/supervisors-portal/expiring-files/licences" profileBase="/profile" />,
    )
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Ana' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Ben' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'File renewed licence photo' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Submit renewal for a' }))
    expect(screen.getByRole('status').textContent).toContain('2 selected')
    const pdf = h.buttons.filter((b) => b.label === 'Download PDF').at(-1)!
    expect(new URLSearchParams(pdf.href.split('?')[1]).get('ids')).toBe('a,b')
  })
})

describe('LicencesTable sort and filters write the URL (server-read, so navigating)', () => {
  it('clicking the Licence expiry header sorts that column server-side', () => {
    renderTable([row()])
    fireEvent.click(screen.getByRole('button', { name: /Guard/ }))
    expect(h.write).toHaveBeenCalledTimes(1)
    const sp = new URLSearchParams('page=4')
    h.write.mock.calls[0][0](sp)
    expect(sp.get('sort')).toBe('name:asc')
    expect(sp.get('page')).toBeNull()
    expect(h.write.mock.calls[0][1]).toEqual({ push: true })
  })

  it('the Code, Status, Renewal and Hard copy headers each write their own sort key, and mark the active one aria-sort', () => {
    renderTable([row()], { sort: 'hard_copy:desc' })
    expect(screen.getByRole('columnheader', { name: /Hard copy/ }).getAttribute('aria-sort')).toBe('descending')
    for (const [label, key] of [['Code', 'code'], ['Status', 'status'], ['Renewal', 'renewal']]) {
      h.write.mockClear()
      fireEvent.click(screen.getByRole('button', { name: new RegExp('^' + label) }))
      const sp = new URLSearchParams()
      h.write.mock.calls[0][0](sp)
      expect(sp.get('sort')).toBe(key + ':asc')
    }
  })

  it('the Overview strip links (window=7 / 14) land on a matching Window option', () => {
    for (const w of ['7', '14']) {
      h.search = `tab=licences&window=${w}&pending=1`
      const { unmount } = renderTable([row()], { from: '2026-11-14', to: '2026-11-21' })
      expect((screen.getByLabelText('Window') as HTMLSelectElement).value).toBe(w)
      unmount()
    }
  })

  it('the Expired window select writes window=expired and drops month / from', () => {
    h.search = 'tab=licences&month=2026-12&from=2026-12-01'
    renderTable([row()])
    fireEvent.change(screen.getByLabelText('Window'), { target: { value: 'expired' } })
    const sp = new URLSearchParams(h.search)
    h.write.mock.calls[0][0](sp)
    expect(sp.get('window')).toBe('expired')
    expect(sp.get('month')).toBeNull()
    expect(sp.get('from')).toBeNull()
  })

  it('the include-renewals checkbox writes pending=1', () => {
    renderTable([row()])
    fireEvent.click(screen.getByLabelText('Include renewals in review'))
    const sp = new URLSearchParams()
    h.write.mock.calls[0][0](sp)
    expect(sp.get('pending')).toBe('1')
  })
})
