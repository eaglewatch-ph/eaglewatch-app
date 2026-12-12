import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

// PR 4b Task 11: recordReliefCoverage answers { ok: true, alreadyRecorded: true } when the same relief is already filed. The dialog stays
// open with a neutral banner and a "Close" button (which calls onSaved, so the DAR refreshes as on a save). A plain success calls onSaved at
// once; { error } uses the rose banner. A REJECTED call (a lost reply may follow a committed write) shows the fixed text, never the rejection's
// message, with ONE action.rejected breadcrumb and ONE router.refresh() together (h34); a NEXT_REDIRECT rejection shows none of them.

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
const breadcrumb = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

const mocks = vi.hoisted(() => ({ recordReliefCoverage: vi.fn(), getReliefGuardHome: vi.fn() }));
vi.mock('../actions', () => ({ recordReliefCoverage: mocks.recordReliefCoverage, getReliefGuardHome: mocks.getReliefGuardHome }));
vi.mock('@/components/pickers/EmployeePicker', () => ({
  default: ({ onChange }: { onChange: (e: { id: string; detachment_id: string | null; detachment_name: string | null } | null) => void }) => (
    <>
      <button type="button" onClick={() => onChange({ id: 'guard-1', detachment_id: 'det-1', detachment_name: 'Home Store' })}>pick guard</button>
      <button type="button" onClick={() => onChange({ id: 'guard-2', detachment_id: null, detachment_name: null })}>pick guard without a store</button>
    </>
  ),
}))

import { ReliefCoverageDialog } from '../ReliefCoverageDialog'

const ALREADY = 'This relief was already recorded.'
const REJECTED = "Couldn't confirm the relief was saved. The page has been refreshed: check the relief list before trying again."

const onSaved = vi.fn()
const onClose = vi.fn()

function renderDialog() {
  const utils = render(<ReliefCoverageDialog open darEntryId="dar-1" onClose={onClose} onSaved={onSaved} />)
  fireEvent.click(screen.getByText('pick guard'))
  const arrived = utils.container.querySelector('input[type="datetime-local"][required]') as HTMLInputElement
  fireEvent.change(arrived, { target: { value: '2026-11-12T08:00' } })
  return utils
}
// the dialog shows the guard's home store (read by getReliefGuardHome) once it lands; saving waits for it, as the real dialog refuses a guard whose store is not yet known
const save = async () => {
  await screen.findByText('Home Store');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Record relief' })) });
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); mocks.getReliefGuardHome.mockResolvedValue({ id: 'det-1', name: 'Home Store' }); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('ReliefCoverageDialog: the result of recordReliefCoverage', () => {
  it('alreadyRecorded: neutral status banner, dialog stays open, onSaved only after "Close"', async () => {
    mocks.recordReliefCoverage.mockResolvedValue({ ok: true, alreadyRecorded: true })
    renderDialog()
    await save()
    const banner = await screen.findByRole('status')
    expect(banner).toHaveTextContent(ALREADY)
    expect(banner.textContent).toBe(ALREADY)
    expect(banner.className).toMatch(/slate/)
    expect(banner.className).not.toMatch(/rose/)
    expect(screen.getByText('Record relief coverage')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Record relief' })).toBeNull()
    expect(onSaved).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('plain { ok: true }: onSaved at once, no banner', async () => {
    mocks.recordReliefCoverage.mockResolvedValue({ ok: true })
    renderDialog()
    await save()
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryByText(ALREADY)).toBeNull()
  })

  it('{ error }: the rose banner with that text, onSaved not called', async () => {
    mocks.recordReliefCoverage.mockResolvedValue({ error: 'The destination store is closed.' })
    renderDialog()
    await save()
    const banner = await screen.findByText('The destination store is closed.')
    expect(banner.className).toMatch(/rose/)
    expect(onSaved).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('ReliefCoverageDialog: a rejected action (h34)', () => {
  it('shows the fixed text, never the rejection message; ONE breadcrumb and ONE refresh together', async () => {
    mocks.recordReliefCoverage.mockRejectedValue(new Error('network down secret_sql_text'))
    renderDialog()
    await save()
    expect(await screen.findByText(REJECTED)).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('secret_sql_text')
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'dar:relief-coverage')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(onSaved).not.toHaveBeenCalled()
    // pending is cleared, so a retry is possible
    expect(screen.getByRole('button', { name: 'Record relief' })).toBeEnabled()
  })

  it('with the server unreachable: no refresh, connection toast shown, fixed text stays without claiming a refresh, Record relief re-enabled', async () => {
    ping.setReachable(false)
    mocks.recordReliefCoverage.mockRejectedValue(new Error('network down'))
    renderDialog()
    await save()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('your changes are still here'), expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.queryByText(REJECTED)).toBeNull()
    expect(screen.getByText(/Couldn't confirm the relief was saved\. Check the relief list once you're back online/)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Record relief' })).toBeEnabled())
  })

  it('a returned { error } after a rejected call (refresh owed) refreshes once the server answers', async () => {
    ping.setReachable(false)
    mocks.recordReliefCoverage.mockRejectedValueOnce(new Error('network down'))
    renderDialog()
    await save()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('your changes are still here'), expect.anything()))
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    mocks.recordReliefCoverage.mockResolvedValueOnce({ error: 'The destination store is closed.' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Record relief' })).toBeEnabled())
    await save()
    expect(await screen.findByText('The destination store is closed.')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT rejection: no banner, no breadcrumb, no refresh', async () => {
    mocks.recordReliefCoverage.mockRejectedValue(nextRedirect())
    renderDialog()
    await save()
    await waitFor(() => expect(mocks.recordReliefCoverage).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Record relief' })).toBeEnabled())
    expect(screen.queryByText(REJECTED)).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})
