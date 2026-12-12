import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react'

// The "No licence date" window of the Licences table: guards on no calendar because the date is missing. The window option and its count,
// the expiry cell, the inert Expiry header, no Notify now (the hint says how the date gets fixed), the empty text, the exports' URL.
const h = vi.hoisted(() => ({ search: '', write: vi.fn(), buttons: [] as Array<{ label: string; href: string }> }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(h.search),
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: h.write, hrefWith: () => '/x' }) }))
vi.mock('../ChasePackButton', () => ({
  default: (p: { label: string; href: string }) => {
    h.buttons.push({ label: p.label, href: p.href })
    return <button type="button" data-href={p.href}>{p.label}</button>
  },
}))
vi.mock('@/components/admin/queue-page/PaginationFooter', () => ({ default: () => null }))
vi.mock('@/components/doc201/RenewalSubmitDialog', () => ({
  default: (p: { target: { guardId: string; guardName: string; currentExpiry: string | null } | null }) => (
    <div data-testid="dialog">{p.target ? `open:${p.target.guardName}:${String(p.target.currentExpiry)}` : 'closed'}</div>
  ),
}))
vi.mock('./actions', () => ({ notifyLicencesNow: vi.fn(), listedLicenceIds: vi.fn(async () => ({ ok: true, data: [] })) }))
vi.mock('@/app/dashboard/supervisors-portal/expiring-files/licences/actions', () => ({ notifyLicencesNow: vi.fn(), listedLicenceIds: vi.fn(async () => ({ ok: true, data: [] })) }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn(), noteServerReached: () => false }))

import LicencesTable from './LicencesTable'
import type { LicenceListParams, LicenceRow } from '@/lib/doc201/licence-list'

const PARAMS: LicenceListParams = { noDate: false, from: null, to: null, expiredOnly: false, includePending: false, detachmentId: null, q: null, sort: 'expiry:asc', page: 1, perPage: 25 }
const NO_DATE: LicenceListParams = { ...PARAMS, noDate: true, sort: 'name:asc' }
const row = (over: Partial<LicenceRow> = {}): LicenceRow => ({
  employeeId: 'e1', fullName: 'Ana Reyes', guardCode: 'G-001', status: 'on_duty', detachmentId: 'd1', detachmentName: 'Alpha Mall',
  commanderName: null, licenceExpiryDate: '2026-11-01', renewalInReview: false, submissionMarkerMissing: false, hardCopyState: null, lastNoticeAt: null, ...over,
})
const noDateRow = (over: Partial<LicenceRow> = {}) => row({ licenceExpiryDate: null, ...over })
const renderIt = (rows: LicenceRow[], extra: Record<string, unknown> = {}, total = rows.length) => render(
  <LicencesTable rows={rows} total={total} today="2026-11-14" params={PARAMS} downloadBase="/d" profileBase="/p" profileSuffix="?tab=documents" {...extra} />,
)
const windowOptions = () => within(screen.getByLabelText('Window')).getAllByRole('option').map((o) => [(o as HTMLOptionElement).value, o.textContent])

beforeEach(() => { h.search = ''; h.buttons = []; h.write.mockClear() })
afterEach(cleanup)

describe('the No licence date window option', () => {
  it('is offered with the count when known, without it when not', () => {
    const { unmount } = renderIt([row()], { noDateCount: 36 })
    expect(windowOptions().at(-1)).toEqual(['nodate', 'No licence date (36)'])
    unmount()
    renderIt([row()], { noDateCount: null })
    expect(windowOptions().at(-1)).toEqual(['nodate', 'No licence date'])
  })

  it('a count of 0 is shown as 0 (the guards were counted), not hidden', () => {
    renderIt([row()], { noDateCount: 0 })
    expect(windowOptions().at(-1)).toEqual(['nodate', 'No licence date (0)'])
  })

  it('selecting it writes window=nodate and clears month / from', () => {
    renderIt([row()], { noDateCount: 3 })
    fireEvent.change(screen.getByLabelText('Window'), { target: { value: 'nodate' } })
    expect(h.write).toHaveBeenCalledTimes(1)
    const sp = new URLSearchParams('tab=licences&month=2026-12&from=2026-12-05&pending=0')
    const apply = h.write.mock.calls[0][0] as (sp: URLSearchParams) => void
    apply(sp)
    expect(sp.get('window')).toBe('nodate')
    expect(sp.has('month')).toBe(false)
    expect(sp.has('from')).toBe(false)
    expect(sp.get('pending')).toBe('0')
  })

  it('is the selected window when the list is the no-date list; its label uses total, but only without a search', () => {
    h.search = 'tab=licences&window=nodate'
    const { unmount } = renderIt([noDateRow()], { params: NO_DATE, noDateCount: null }, 36)
    expect((screen.getByLabelText('Window') as HTMLSelectElement).value).toBe('nodate')
    expect(windowOptions().at(-1)).toEqual(['nodate', 'No licence date (36)'])
    unmount()
    renderIt([noDateRow()], { params: { ...NO_DATE, q: 'cruz' }, noDateCount: null }, 2)
    expect(windowOptions().at(-1)).toEqual(['nodate', 'No licence date'])
  })

  it('the calendar windows are still there and the date-having default is unchanged', () => {
    renderIt([row()])
    expect(windowOptions().slice(0, 2)).toEqual([['', 'All with a licence date'], ['expired', 'Expired']])
  })
})

describe('the no-date list (admin)', () => {
  beforeEach(() => { h.search = 'tab=licences&window=nodate' })
  const noDateProps = (extra: Record<string, unknown> = {}) => ({ params: NO_DATE, canNotify: true, ...extra })

  it('shows a dash and "No date" in the expiry cell, never a date or days text, and no off-duty marker', () => {
    renderIt([noDateRow()], noDateProps())
    const cells = within(screen.getAllByRole('row')[1]).getAllByRole('cell')
    expect(cells.some((c) => c.textContent === '—No date')).toBe(true)
    expect(screen.queryByText('Expired — should be off duty')).toBeNull()
    expect(within(screen.getAllByRole('row')[1]).queryByText(/\b(ago|in \d+ days?)\b/)).toBeNull()
  })

  it('the Flags column says "No licence date on file"', () => {
    renderIt([noDateRow()], noDateProps())
    expect(screen.getByText('No licence date on file')).toBeTruthy()
  })

  it('has NO Notify now (not even for an edit-capable admin) and shows the admin hint', () => {
    renderIt([noDateRow()], noDateProps())
    expect(screen.queryByText('Notify now')).toBeNull()
    expect(screen.getByText("These guards have no licence date, so no notice can be sent until a date is entered. Set the date on the profile's Documents tab.")).toBeTruthy()
  })

  it('Notify now is still there in every other window', () => {
    h.search = ''
    renderIt([row()], { canNotify: true })
    expect(screen.getByText('Notify now')).toBeTruthy()
    expect(screen.queryByText(/no licence date, so no notice/)).toBeNull()
  })

  it('the Expiry header is not sortable; Guard and Detachment still are; the Last notice column is dropped', () => {
    renderIt([noDateRow()], noDateProps())
    expect(screen.queryByRole('button', { name: /Licence expiry/ })).toBeNull()
    expect(screen.getByRole('columnheader', { name: 'Licence expiry' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Hard copy/ })).toBeNull()
    expect(screen.getByRole('columnheader', { name: 'Hard copy' })).toBeTruthy()
    for (const n of [/^Code/, /^Status/, /^Renewal/]) expect(screen.getByRole('button', { name: n })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Guard/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Detachment/ })).toBeTruthy()
    expect(screen.queryByRole('columnheader', { name: 'Last notice' })).toBeNull()
  })

  it('in the calendar windows the Expiry header sorts', () => {
    h.search = ''
    renderIt([row()])
    fireEvent.click(screen.getByRole('button', { name: /Licence expiry/ }))
    expect(h.write).toHaveBeenCalled()
  })

  it('the empty list says "No guards without a licence date", spanning the dropped column', () => {
    renderIt([], noDateProps())
    const cell = screen.getByText('No guards without a licence date')
    expect(cell.getAttribute('colspan')).toBe('10')
  })

  it('the exports carry window=nodate; ticking works for the downloads; the guard link goes to the Documents tab', () => {
    renderIt([noDateRow()], noDateProps())
    fireEvent.click(screen.getByLabelText('Select Ana Reyes'))
    for (const label of ['Download PDF', 'Download Excel']) {
      const q = new URLSearchParams(screen.getByText(label).getAttribute('data-href')!.split('?')[1])
      expect(q.get('window')).toBe('nodate')
      expect(q.get('ids')).toBe('e1')
    }
    expect(screen.getByRole('link', { name: 'Ana Reyes' }).getAttribute('href')).toBe('/p/e1?tab=documents')
  })

  it('no "File renewed licence photo" on the admin tab (admins set the date on the profile)', () => {
    renderIt([noDateRow()], noDateProps())
    expect(screen.queryByText('File renewed licence photo')).toBeNull()
  })
})

describe('the no-date list (supervisor portal): F4', () => {
  beforeEach(() => { h.search = 'tab=licences&window=nodate&det=D1' })
  const portal = (extra: Record<string, unknown> = {}) => ({
    params: NO_DATE, scope: 'portal', fileRenewal: true, canNotify: true, carryParams: ['det'], profileBase: '/p/guards', profileSuffix: '', ...extra,
  })

  it('keeps the "File renewed licence photo" button; the dialog opens for the guard with no current expiry', () => {
    renderIt([noDateRow()], portal())
    fireEvent.click(screen.getByText('File renewed licence photo'))
    expect(screen.getByTestId('dialog').textContent).toBe('open:Ana Reyes:null')
  })

  it('still disabled while a renewal is already waiting', () => {
    renderIt([noDateRow({ renewalInReview: true })], portal({ params: { ...NO_DATE, includePending: true } }))
    expect((screen.getByText('File renewed licence photo') as HTMLButtonElement).disabled).toBe(true)
  })

  it('has no Notify now and the portal hint: file the photo, HR enters the date', () => {
    renderIt([noDateRow()], portal())
    expect(screen.queryByText('Notify now')).toBeNull()
    expect(screen.getByText("These guards have no licence date, so no notice can be sent until a date is entered. File the licence photo; HR enters the date.")).toBeTruthy()
    expect(screen.queryByText(/Documents tab/)).toBeNull()
  })

  it('the exports carry the roster scope and window=nodate; the renewal column is counted in the empty row', () => {
    renderIt([noDateRow()], portal())
    const q = new URLSearchParams(screen.getByText('Download Excel').getAttribute('data-href')!.split('?')[1])
    expect(q.get('window')).toBe('nodate')
    expect(q.get('det')).toBe('D1')
    cleanup()
    renderIt([], portal())
    expect(screen.getByText('No guards without a licence date').getAttribute('colspan')).toBe('11')
  })
})
