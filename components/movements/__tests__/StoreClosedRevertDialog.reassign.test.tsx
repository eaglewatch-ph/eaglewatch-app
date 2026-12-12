import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
// Real useSafeRefresh (see StoreClosedRevertDialog.test.tsx): only the router and the reachability probe are faked.
const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
// A picker stand-in: one button per "store" the test can pick, reporting through the real onChange contract.
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange, searchOpts }: { onChange?: (d: { id: string } | null) => void; searchOpts?: { activeOnly?: boolean } }) => (
    <div data-testid="picker" data-active-only={String(searchOpts?.activeOnly)}>
      <button type="button" onClick={() => onChange?.({ id: 'd-open' })}>pick Open Mall</button>
      <button type="button" onClick={() => onChange?.(null)}>clear pick</button>
    </div>
  ),
}))

import { REASSIGN_CONFIRM_LABEL, REASSIGN_DESCRIPTION, REASSIGN_TITLE } from '../ReassignStorePicker'
import { QUEUE_ADVANCE_SETTLE_MS, useStoreClosedPrompt, type StoreClosedInfo } from '../StoreClosedRevertDialog'

const info: StoreClosedInfo = { kind: 'revert', canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store', endDate: '2026-10-01', guardName: 'Juan' }
const MSG = 'Juan would go back to Old Store, which closed on Oct 1, 2026. Reopen the store first, or confirm to put the guard back without a store.'

const confirm = vi.fn()
const reassign = vi.fn()
function Harness({ withReassign = true }: { withReassign?: boolean }) {
  const { intercept, dialog: node } = useStoreClosedPrompt()
  return (<><button onClick={() => { intercept({ ok: false, error: MSG, storeClosed: info }, confirm, withReassign ? reassign : undefined) }}>go</button>{node}</>)
}

// The settle window only follows a queue advance; a first open has none, so no wait is needed here.
beforeEach(() => { vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true }))) })
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals() })

const open = async (props: { withReassign?: boolean } = {}) => {
  render(<Harness {...props} />)
  fireEvent.click(screen.getByText('go'))
  await dialog()
}

describe('StoreClosedRevertDialog: "Reassign to an open store" (X2)', () => {
  it('is offered beside "Restore without a store" only when the caller can reassign', async () => {
    await open()
    expect(await dialogBtn('Reassign to an open store')).toBeEnabled()
    expect(await dialogBtn('Restore without a store')).toBeEnabled()
    cleanup()
    await open({ withReassign: false })
    expect(screen.queryByRole('button', { name: 'Reassign to an open store' })).toBeNull()
  })

  it('opens an open-stores-only picker; confirm stays disabled until a store is picked, then runs reassign(id) once, never the plain restore', async () => {
    const slow = deferred<void>()
    reassign.mockImplementation(() => slow.promise)
    await open()
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Reassign to an open store?')
    expect(screen.getByTestId('picker')).toHaveAttribute('data-active-only', 'true')
    expect(await dialogBtn('Put back and reassign')).toBeDisabled()
    fireEvent.click(screen.getByText('pick Open Mall'))
    const btn = await dialogBtn('Put back and reassign')
    await waitFor(() => expect(btn).toBeEnabled())
    fireEvent.click(btn)
    fireEvent.click(btn) // a double click submits once
    expect(await dialogBtn('Reassigning…')).toBeDisabled()
    slow.resolve()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(reassign).toHaveBeenCalledTimes(1)
    expect(reassign).toHaveBeenCalledWith('d-open')
    expect(confirm).not.toHaveBeenCalled()
  })

  it('the reassign step never mentions a "request": the same copy serves movement and loan surfaces, not only Guard Requests', async () => {
    await open()
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('The guard is put back first, without a store')
    expect(dlg.textContent ?? '').not.toMatch(/request/i)
    for (const c of [REASSIGN_TITLE, REASSIGN_DESCRIPTION, REASSIGN_CONFIRM_LABEL]) expect(c).not.toMatch(/request/i)
  })

  it('clearing the pick disables confirm again', async () => {
    await open()
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    fireEvent.click(await screen.findByText('pick Open Mall'))
    await waitFor(async () => expect(await dialogBtn('Put back and reassign')).toBeEnabled())
    fireEvent.click(screen.getByText('clear pick'))
    await waitFor(async () => expect(await dialogBtn('Put back and reassign')).toBeDisabled())
    expect(reassign).not.toHaveBeenCalled()
  })

  it('Back returns to the first choice with no call; Escape and Cancel run nothing', async () => {
    const u = userEvent.setup()
    await open()
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    fireEvent.click(await dialogBtn('Back'))
    expect(await dialog()).toHaveTextContent('Put the guard back without a store?')
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    await u.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(reassign).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('Escape is inert while the reassign is running', async () => {
    const u = userEvent.setup()
    const slow = deferred<void>()
    reassign.mockImplementation(() => slow.promise)
    await open()
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    fireEvent.click(await screen.findByText('pick Open Mall'))
    const btn = await dialogBtn('Put back and reassign')
    await waitFor(() => expect(btn).toBeEnabled())
    fireEvent.click(btn)
    await dialogBtn('Reassigning…')
    await u.keyboard('{Escape}')
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    slow.resolve()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a rejected reassign shows the fixed retry text, never the exception', async () => {
    reassign.mockRejectedValue(new Error('pg: secret detail'))
    await open()
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    fireEvent.click(await screen.findByText('pick Open Mall'))
    const btn = await dialogBtn('Put back and reassign')
    await waitFor(() => expect(btn).toBeEnabled())
    fireEvent.click(btn)
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(JSON.stringify(toast.error.mock.calls)).not.toContain('secret detail')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // the owner's one repaint of a choice that may have committed
  })

  it('a prompt that replaces another is settling: its third button is aria-disabled and a click on it does nothing, until the window passes', async () => {
    function Two() {
      const { intercept, dialog: node } = useStoreClosedPrompt()
      return (<><button onClick={() => { intercept({ ok: false, error: MSG, storeClosed: info }, confirm, reassign); intercept({ ok: false, error: MSG, storeClosed: info }, confirm, reassign) }}>go2</button>{node}</>)
    }
    render(<Two />)
    fireEvent.click(screen.getByText('go2'))
    await dialog()
    fireEvent.click(await dialogBtn('Restore without a store'))   // the first prompt is confirmed; the second takes its place, settling
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    const third = await dialogBtn('Reassign to an open store')
    expect(third).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(third)
    expect(await dialog()).toHaveTextContent('Put the guard back without a store?') // no step change
    await waitFor(() => expect(third).not.toHaveAttribute('aria-disabled'), { timeout: QUEUE_ADVANCE_SETTLE_MS + 1500 })
    fireEvent.click(third)
    expect(await dialog()).toHaveTextContent('Reassign to an open store?')
  })
})
