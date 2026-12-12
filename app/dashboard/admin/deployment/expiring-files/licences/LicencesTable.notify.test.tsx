import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

// Notify now + the ticked-guard drift bar (#2105) on the licence lists. The server actions are scripted; what is asserted is the table's own
// behaviour: when the button shows and is enabled, the confirm, painting from the action result then ONE safe refresh, the fixed retry text,
// and which ticked guards the drift bar offers to untick.
const h = vi.hoisted(() => ({
  search: '', adminNotify: vi.fn(), adminListed: vi.fn(), portalNotify: vi.fn(), portalListed: vi.fn(), safeRefresh: vi.fn(), crumb: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(h.search),
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '/x' }) }))
vi.mock('../ChasePackButton', () => ({ default: (p: { label: string; href: string }) => <button type="button" data-href={p.href}>{p.label}</button> }))
vi.mock('@/components/admin/queue-page/PaginationFooter', () => ({ default: () => null }))
vi.mock('@/components/doc201/RenewalSubmitDialog', () => ({ default: () => null }))
vi.mock('./actions', () => ({ notifyLicencesNow: h.adminNotify, listedLicenceIds: h.adminListed }))
vi.mock('@/app/dashboard/supervisors-portal/expiring-files/licences/actions', () => ({ notifyLicencesNow: h.portalNotify, listedLicenceIds: h.portalListed }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => h.safeRefresh, noteServerReached: () => false }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: h.crumb }))

import LicencesTable from './LicencesTable'
import type { LicenceListParams, LicenceRow } from '@/lib/doc201/licence-list'

const PARAMS: LicenceListParams = { noDate: false, from: null, to: null, expiredOnly: false, includePending: false, detachmentId: null, q: null, sort: 'expiry:asc', page: 1, perPage: 25 }
const row = (n: number): LicenceRow => ({
  employeeId: `e${n}`, fullName: `Guard ${n}`, guardCode: `G-${n}`, status: 'on_duty', detachmentId: 'd1', detachmentName: 'Alpha Mall',
  commanderName: null, licenceExpiryDate: '2026-11-01', renewalInReview: false, submissionMarkerMissing: false, hardCopyState: null, lastNoticeAt: null,
})
const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => row(i + 1))
const el = (rows: LicenceRow[], extra: Record<string, unknown> = {}) => (
  <LicencesTable rows={rows} total={rows.length} today="2026-11-14" params={PARAMS} downloadBase="/d" profileBase="/p" {...extra} />
)
const tick = (name: string) => fireEvent.click(screen.getByLabelText(`Select ${name}`))

beforeEach(() => {
  vi.clearAllMocks(); h.search = ''
  h.adminListed.mockResolvedValue({ ok: true, data: [] }); h.portalListed.mockResolvedValue({ ok: true, data: [] })
})
afterEach(cleanup)

describe('Notify now button', () => {
  it('is hidden without canNotify (a view-only admin)', () => {
    render(el(rowsOf(2)))
    expect(screen.queryByText('Notify now')).toBeNull()
  })

  it('is disabled with no ticks (and says why), and above 50 ticks (with the count)', () => {
    render(el(rowsOf(51), { canNotify: true, params: { ...PARAMS, perPage: 100 } }))
    const btn = screen.getByText('Notify now') as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    expect(btn.title).toBe('Tick the guards to notify.')
    fireEvent.click(screen.getByLabelText('Select all rows on this page'))
    expect(btn.disabled).toBe(true)
    expect(btn.title).toBe('Notify at most 50 guards at a time (51 ticked).')
  })

  it('opens the confirm dialog with the count; Cancel sends nothing', async () => {
    render(el(rowsOf(3), { canNotify: true }))
    tick('Guard 1'); tick('Guard 2')
    fireEvent.click(screen.getByText('Notify now'))
    expect(await dialog()).toHaveTextContent('Send the licence notice now to 2 guards and their supervisors?')
    fireEvent.click(await dialogBtn('Cancel'))
    expect(h.adminNotify).not.toHaveBeenCalled()
  })

  it('confirm: calls the admin action with the ticked ids, paints the result line, then ONE safe refresh', async () => {
    h.adminNotify.mockResolvedValue({ ok: true, data: { results: [], summary: "Sent for 1 guard (1 to the supervisor or HR, 0 on the guard's own account)." } })
    render(el(rowsOf(3), { canNotify: true }))
    tick('Guard 2')
    fireEvent.click(screen.getByText('Notify now'))
    expect(await dialog()).toHaveTextContent('to 1 guard and their supervisors?')
    fireEvent.click(await dialogBtn('Send now'))
    await waitFor(() => expect(screen.getByRole('status', { name: '' }).textContent).toBeTruthy())
    expect(h.adminNotify).toHaveBeenCalledWith(['e2'])
    expect(await screen.findByText(/Sent for 1 guard/)).toBeTruthy()
    expect(h.safeRefresh).toHaveBeenCalledTimes(1)
    expect(h.portalNotify).not.toHaveBeenCalled()
  })

  it('a returned error is shown as is, with no refresh', async () => {
    h.adminNotify.mockResolvedValue({ error: 'The daily notice run is busy. Try again in a minute.' })
    render(el(rowsOf(2), { canNotify: true }))
    tick('Guard 1')
    fireEvent.click(screen.getByText('Notify now'))
    fireEvent.click(await dialogBtn('Send now'))
    expect(await screen.findByText('The daily notice run is busy. Try again in a minute.')).toBeTruthy()
    expect(h.safeRefresh).not.toHaveBeenCalled()
  })

  it('a rejected call shows the fixed retry text (never the exception text), a breadcrumb and one safe refresh', async () => {
    h.adminNotify.mockRejectedValue(new Error('secret stack detail'))
    render(el(rowsOf(2), { canNotify: true }))
    tick('Guard 1')
    fireEvent.click(screen.getByText('Notify now'))
    fireEvent.click(await dialogBtn('Send now'))
    expect(await screen.findByText(/Could not send the notices — check your connection and try again/)).toBeTruthy()
    expect(screen.queryByText(/secret stack detail/)).toBeNull()
    expect(h.crumb).toHaveBeenCalledWith('action.rejected', 'licences:notify-now')
    expect(h.safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('the portal flavour sends the roster scope params from the URL with the ids', async () => {
    h.search = 'tab=licences&det=D1&sup=S1&junk=x'
    h.portalNotify.mockResolvedValue({ ok: true, data: { results: [], summary: '1 not in your detachments.' } })
    render(el(rowsOf(2), { canNotify: true, scope: 'portal', carryParams: ['det', 'dets', 'sup', 'client', 'view'] }))
    tick('Guard 1')
    fireEvent.click(screen.getByText('Notify now'))
    fireEvent.click(await dialogBtn('Send now'))
    await screen.findByText('1 not in your detachments.')
    expect(h.portalNotify).toHaveBeenCalledWith({ det: 'D1', sup: 'S1' }, ['e1'])
    expect(h.adminNotify).not.toHaveBeenCalled()
  })
})

describe('ticked guards that left the list (#2105)', () => {
  it('asks the server which ticked guards are still listed when rows change, offers to untick exactly the missing ones, and the download ids drop them', async () => {
    const { rerender } = render(el(rowsOf(3)))
    tick('Guard 1'); tick('Guard 2'); tick('Guard 3')
    expect(h.adminListed).not.toHaveBeenCalled()
    h.adminListed.mockResolvedValue({ ok: true, data: ['e3'] })
    rerender(el([row(3)]))
    expect(await screen.findByText('2 of the ticked guards are no longer listed.')).toBeTruthy()
    expect(h.adminListed).toHaveBeenCalledWith({}, expect.arrayContaining(['e1', 'e2', 'e3']))
    const pdf = () => new URLSearchParams(screen.getByText('Download PDF').getAttribute('data-href')!.split('?')[1]).get('ids')
    expect(pdf()?.split(',').sort()).toEqual(['e1', 'e2', 'e3'])
    fireEvent.click(screen.getByText('Untick them'))
    expect(screen.queryByText(/no longer listed/)).toBeNull()
    expect(pdf()).toBe('e3')
    expect(within(screen.getByRole('region', { name: 'Selected guards' })).getByText('1 selected')).toBeTruthy()
  })

  it('no ticks: nothing is asked of the server', () => {
    const { rerender } = render(el(rowsOf(2)))
    rerender(el(rowsOf(1)))
    expect(h.adminListed).not.toHaveBeenCalled()
  })
})
