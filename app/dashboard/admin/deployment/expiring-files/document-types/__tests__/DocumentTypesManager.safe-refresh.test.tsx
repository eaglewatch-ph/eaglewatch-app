// @vitest-environment jsdom
// h34: the document-type toggle repaints through useSafeRefresh, never a bare router.refresh(): ok -> one refresh through the ping probe;
// ok with the server unreachable -> no router.refresh, the connection-lost toast; a returned error -> its text, no refresh.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const breadcrumb = vi.hoisted(() => vi.fn())
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const setDocumentTypeActive = vi.fn()
const upsertDocumentType = vi.fn()
vi.mock('@/lib/employees/document-types', () => ({
  upsertDocumentType: (...a: unknown[]) => upsertDocumentType(...a),
  setDocumentTypeActive: (...a: unknown[]) => setDocumentTypeActive(...a),
}))

import DocumentTypesManager from '../DocumentTypesManager'

const TYPE = {
  id: 't1', key: 'nbi', label: 'NBI Clearance', default_validity_months: 12, requires_expiry: true,
  is_required: true, applies_to: 'all' as const, reminder_days: [60, 30, 7], sort_order: 1, is_active: true,
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => { refresh.mockReset(); setDocumentTypeActive.mockReset(); upsertDocumentType.mockReset(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

const retire = () => fireEvent.click(screen.getByRole('switch', { name: 'Retire NBI Clearance' }))

describe('DocumentTypesManager safe refresh', () => {
  it('ok: refreshes once through the probe', async () => {
    setDocumentTypeActive.mockResolvedValue({ ok: true })
    render(<DocumentTypesManager initialTypes={[TYPE]} />)
    retire()
    await expectRefreshed(refresh, 1)
    expect(setDocumentTypeActive).toHaveBeenCalledWith('t1', false)
    expect(ping.pings()).toBeGreaterThan(0)
  })

  it('ok with the server unreachable: no router.refresh, the connection-lost toast shows', async () => {
    ping.setReachable(false)
    setDocumentTypeActive.mockResolvedValue({ ok: true })
    render(<DocumentTypesManager initialTypes={[TYPE]} />)
    retire()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await expectNotRefreshed(refresh)
  })

  it('a returned error shows its text and does not refresh', async () => {
    setDocumentTypeActive.mockResolvedValue({ ok: false, error: 'Not allowed' })
    render(<DocumentTypesManager initialTypes={[TYPE]} />)
    retire()
    expect(await screen.findByText('Not allowed')).toBeTruthy()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})

const SIGNED_OUT = [
  ['the middleware 401 text', () => new Error(SIGNED_OUT_BODY)],
  ['a signed-out digest', () => Object.assign(new Error('Signed out.'), { digest: SIGNED_OUT_DIGEST })],
] as const
const TOGGLE_FAILED = 'Retire failed — check your connection and try again. It may already be retired.'
const SAVE_FAILED = 'Save failed — check your connection and try again. It may already be saved.'

describe('DocumentTypesManager: a rejected toggle', () => {
  it('shows the fixed text (never the exception), leaves a breadcrumb and refreshes once through the probe', async () => {
    setDocumentTypeActive.mockRejectedValue(new Error('boom: internal detail'))
    render(<DocumentTypesManager initialTypes={[TYPE]} />)
    retire()
    expect(await screen.findByText(TOGGLE_FAILED)).toBeTruthy()
    expect(screen.queryByText(/boom/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'document-types:toggle-active')
    await expectRefreshed(refresh, 1)
  })

  it('with the server unreachable: the text stays, nothing is refreshed', async () => {
    ping.setReachable(false)
    setDocumentTypeActive.mockRejectedValue(new TypeError('Failed to fetch'))
    render(<DocumentTypesManager initialTypes={[TYPE]} />)
    retire()
    expect(await screen.findByText(TOGGLE_FAILED)).toBeTruthy()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(refresh)
  })

  it.each(SIGNED_OUT)('signed out (%s): the signed-out note, no probe, no refresh', async (_n, make) => {
    setDocumentTypeActive.mockRejectedValue(make())
    render(<DocumentTypesManager initialTypes={[TYPE]} />)
    retire()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    await expectNotRefreshed(refresh)
    expect(ping.pings()).toBe(0)
  })

  it('a redirect shows nothing, records nothing, refreshes nothing', async () => {
    setDocumentTypeActive.mockRejectedValue(nextRedirect())
    render(<DocumentTypesManager initialTypes={[TYPE]} />)
    retire()
    await waitFor(() => expect(setDocumentTypeActive).toHaveBeenCalledTimes(1))
    await expectNotRefreshed(refresh)
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(screen.queryByText(TOGGLE_FAILED)).toBeNull()
  })

  it('rejection -> unreachable -> a returned error: the owed refresh runs once', async () => {
    ping.setReachable(false)
    setDocumentTypeActive.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    render(<DocumentTypesManager initialTypes={[TYPE]} />)
    retire()
    expect(await screen.findByText(TOGGLE_FAILED)).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    ping.setReachable(true)
    setDocumentTypeActive.mockResolvedValueOnce({ ok: false, error: 'Not allowed' })
    retire()
    expect(await screen.findByText('Not allowed')).toBeTruthy()
    await expectRefreshed(refresh, 1)
  })
})

describe('DocumentTypesManager: a rejected save keeps the dialog and what was typed', () => {
  async function save() {
    render(<DocumentTypesManager initialTypes={[TYPE]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add type' }))
    fireEvent.change(await screen.findByLabelText(/^Label/), { target: { value: 'Police Clearance' } })
    fireEvent.change(screen.getByLabelText(/^Key/), { target: { value: 'police' } })
    fireEvent.click(screen.getByRole('button', { name: /^(Save|Add|Create)/ }))
  }

  it('rejected: fixed text in the dialog, a breadcrumb, one probed refresh, the typed label stays', async () => {
    upsertDocumentType.mockRejectedValue(new Error('boom: internal detail'))
    await save()
    expect(await screen.findByText(SAVE_FAILED)).toBeTruthy()
    expect(screen.queryByText(/boom/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'document-types:save')
    await expectRefreshed(refresh, 1)
    expect((screen.getByLabelText(/^Label/) as HTMLInputElement).value).toBe('Police Clearance')
  })

  it('rejected while the server is unreachable: nothing is refreshed', async () => {
    ping.setReachable(false)
    upsertDocumentType.mockRejectedValue(new TypeError('Failed to fetch'))
    await save()
    expect(await screen.findByText(SAVE_FAILED)).toBeTruthy()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(refresh)
  })

  it.each(SIGNED_OUT)('signed out (%s): the signed-out note, the typed label stays, no refresh', async (_n, make) => {
    upsertDocumentType.mockRejectedValue(make())
    await save()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    expect((screen.getByLabelText(/^Label/) as HTMLInputElement).value).toBe('Police Clearance')
    await expectNotRefreshed(refresh)
    expect(ping.pings()).toBe(0)
  })
})
