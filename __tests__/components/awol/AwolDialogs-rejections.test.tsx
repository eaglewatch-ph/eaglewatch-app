// @vitest-environment jsdom
// AddressEditDialog and LastDutyDateDialog: a save that REJECTS keeps the dialog open with what was typed, shows fixed text (never the exception),
// leaves one breadcrumb and refreshes once through the probe (the save may have landed); nothing is refreshed while the server is unreachable or the
// user is signed out; a redirect is quiet; a returned error refreshes only when an earlier rejection left a refresh owed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(), saveAddress: vi.fn(), queueRemail: vi.fn(), saveDate: vi.fn(), breadcrumb: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mocks.refresh }) }))
vi.mock('@/app/dashboard/admin/deployment/awol-notices/actions', () => ({
  updateGuardMailingAddress: mocks.saveAddress,
  queueNoticeRemail: mocks.queueRemail,
  updateCaseLastDutyDate: mocks.saveDate,
}))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => mocks.breadcrumb(...a) }))

import AddressEditDialog from '@/components/awol/AddressEditDialog'
import LastDutyDateDialog from '@/components/awol/LastDutyDateDialog'

const onOpenChange = vi.fn()
const onSaved = vi.fn()

const addressEl = (initial = { street: '', barangay: '', city: '', postalCode: '' }, open = true) => (
  <AddressEditDialog open={open} onOpenChange={onOpenChange} employeeId="e1" guardName="Juan Dela Cruz" onSaved={onSaved} initial={initial} />
)
const lastDutyEl = (initial = '', open = true) => (
  <LastDutyDateDialog open={open} onOpenChange={onOpenChange} caseId="c1" guardName="Juan Dela Cruz" initial={initial} max="2026-10-01" onSaved={onSaved} />
)
const address = () => render(addressEl())
const lastDuty = () => render(lastDutyEl())

const DIALOGS = [
  {
    name: 'AddressEditDialog', mount: address, fn: () => mocks.saveAddress, area: 'awol-address:save',
    type: () => fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: '1 Main St' } }),
    typed: () => (screen.getAllByRole('textbox')[0] as HTMLInputElement).value === '1 Main St',
    submit: () => fireEvent.click(screen.getByRole('button', { name: 'Save address' })),
    // The same dialog re-rendered with the row's refreshed values / closed / opened again.
    refreshed: (v: ReturnType<typeof render>) => v.rerender(addressEl({ street: 'Saved St', barangay: 'B', city: 'C', postalCode: '1000' })),
    closed: (v: ReturnType<typeof render>) => v.rerender(addressEl({ street: 'Saved St', barangay: 'B', city: 'C', postalCode: '1000' }, false)),
    reopened: (v: ReturnType<typeof render>) => v.rerender(addressEl({ street: 'Saved St', barangay: 'B', city: 'C', postalCode: '1000' }, true)),
    seeded: () => (screen.getAllByRole('textbox')[0] as HTMLInputElement).value === 'Saved St',
  },
  {
    name: 'LastDutyDateDialog', mount: lastDuty, fn: () => mocks.saveDate, area: 'awol-last-duty:save',
    type: () => fireEvent.change(document.querySelector('input[type="date"]') as HTMLInputElement, { target: { value: '2026-09-01' } }),
    typed: () => (document.querySelector('input[type="date"]') as HTMLInputElement).value === '2026-09-01',
    submit: () => fireEvent.click(screen.getByRole('button', { name: 'Save date' })),
    refreshed: (v: ReturnType<typeof render>) => v.rerender(lastDutyEl('2026-08-15')),
    closed: (v: ReturnType<typeof render>) => v.rerender(lastDutyEl('2026-08-15', false)),
    reopened: (v: ReturnType<typeof render>) => v.rerender(lastDutyEl('2026-08-15', true)),
    seeded: () => (document.querySelector('input[type="date"]') as HTMLInputElement).value === '2026-08-15',
  },
] as const

const TEXT = 'Save failed — check your connection and try again. It may already be saved.'
const SIGNED_OUT = [
  ['the middleware 401 text', () => new Error(SIGNED_OUT_BODY)],
  ['a signed-out digest', () => Object.assign(new Error('Signed out.'), { digest: SIGNED_OUT_DIGEST })],
] as const

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.clearAllMocks()
  for (const k of ['saveAddress', 'queueRemail', 'saveDate'] as const) mocks[k].mockReset()
  ping = stubPing()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe.each(DIALOGS)('$name: a rejected save', (d) => {
  it('keeps the dialog open with the input, shows the fixed text (never the exception), leaves a breadcrumb and refreshes once through the probe', async () => {
    d.fn().mockRejectedValue(new Error('boom: internal detail'))
    d.mount()
    d.type()
    d.submit()
    expect(await screen.findByText(TEXT)).toBeTruthy()
    expect(screen.queryByText(/boom/)).toBeNull()
    expect(mocks.breadcrumb).toHaveBeenCalledWith('action.rejected', d.area)
    expect(d.typed()).toBe(true)
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalled()
    await expectRefreshed(mocks.refresh, 1)
  })

  it('a recovery refresh that brings new row values while the dialog is open keeps the typed input and the "may already be saved" text; reopening re-seeds', async () => {
    d.fn().mockRejectedValue(new Error('boom'))
    const view = d.mount()
    d.type()
    d.submit()
    expect(await screen.findByText(TEXT)).toBeTruthy()
    d.refreshed(view)
    expect(screen.getByText(TEXT)).toBeTruthy()
    expect(d.typed()).toBe(true)
    expect(d.seeded()).toBe(false)
    d.closed(view)
    d.reopened(view)
    expect(d.seeded()).toBe(true)
    expect(screen.queryByText(TEXT)).toBeNull()
  })

  it('with the server unreachable: the text stays, nothing is refreshed', async () => {
    ping.setReachable(false)
    d.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    d.mount()
    d.type()
    d.submit()
    expect(await screen.findByText(TEXT)).toBeTruthy()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(mocks.refresh)
    expect(d.typed()).toBe(true)
  })

  it.each(SIGNED_OUT)('signed out (%s): the signed-out note, input kept, no probe, no refresh', async (_n, make) => {
    d.fn().mockRejectedValue(make())
    d.mount()
    d.type()
    d.submit()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    await expectNotRefreshed(mocks.refresh)
    expect(ping.pings()).toBe(0)
    expect(d.typed()).toBe(true)
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('a redirect shows nothing, records nothing and refreshes nothing', async () => {
    d.fn().mockRejectedValue(nextRedirect())
    d.mount()
    d.type()
    d.submit()
    await waitFor(() => expect(d.fn()).toHaveBeenCalledTimes(1))
    await expectNotRefreshed(mocks.refresh)
    expect(mocks.breadcrumb).not.toHaveBeenCalled()
    expect(screen.queryByText(TEXT)).toBeNull()
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('a returned error with nothing owed shows it and refreshes nothing', async () => {
    d.fn().mockResolvedValue({ ok: false, error: 'No access' })
    d.mount()
    d.type()
    d.submit()
    expect(await screen.findByText('No access')).toBeTruthy()
    await expectNotRefreshed(mocks.refresh)
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('rejection -> unreachable -> returned error: the owed refresh runs once', async () => {
    ping.setReachable(false)
    d.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'))
    d.mount()
    d.type()
    d.submit()
    expect(await screen.findByText(TEXT)).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalled()) // the connection-lost toast: a refresh is owed
    await waitFor(() => expect(screen.getAllByRole('button').some((b) => /^Save (address|date)$/.test(b.textContent ?? '')) ).toBe(true))
    ping.setReachable(true)
    d.fn().mockResolvedValueOnce({ ok: false, error: 'No access' })
    d.submit()
    expect(await screen.findByText('No access')).toBeTruthy()
    await expectRefreshed(mocks.refresh, 1)
  })

  it('an ok save closes the dialog and calls onSaved without a client refresh of its own', async () => {
    d.fn().mockResolvedValue({ ok: true, data: undefined })
    d.mount()
    d.type()
    d.submit()
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    await expectNotRefreshed(mocks.refresh)
  })
})
