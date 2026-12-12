import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))

import { useStoreClosedPrompt } from '../StoreClosedRevertDialog'

// The expired-licence duty block's reason prompt (plan 2026-11-17-licence-duty-block, O8), shared by every movement and Guard Request
// reversal through the store-closed prompt owner. Each case names the production failure it catches.
const SENTENCE = "This person's security licence is expired and this cannot be undone automatically. A Deployment editor can undo it by giving a reason."
const editor = { unprovable: true, state: 'expired' as const, date: '2026-03-05', canOverride: true }
const nonEditor = { ...editor, canOverride: false }

const storeConfirm = vi.fn()
const licenceRetry = vi.fn()
function Harness({ blocked, retry = true }: { blocked: typeof editor; retry?: boolean }) {
  const { intercept, dialog: node } = useStoreClosedPrompt()
  return (
    <>
      <button onClick={() => { intercept({ ok: false, error: SENTENCE, licenceBlocked: blocked }, storeConfirm, undefined, retry ? licenceRetry : undefined) }}>go</button>
      {node}
    </>
  )
}

beforeEach(() => { vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true }))) })
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('the licence reason prompt', () => {
  it('a Deployment editor gets the reason box; the confirm stays disabled until a reason exists and then re-runs with the TRIMMED reason, never the store-closed confirm [box shown to everyone; reason dropped]', async () => {
    render(<Harness blocked={editor} />)
    fireEvent.click(screen.getByText('go'))
    const dlg = await dialog()
    expect(dlg.textContent).toContain(SENTENCE)
    const confirmBtn = await dialogBtn('Complete with this reason')
    expect(confirmBtn).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Reason for override'), { target: { value: '   renewal filed at the office  ' } })
    await waitFor(() => expect(confirmBtn).toBeEnabled())
    fireEvent.click(confirmBtn)
    await waitFor(() => expect(licenceRetry).toHaveBeenCalledTimes(1))
    expect(licenceRetry).toHaveBeenCalledWith('renewal filed at the office')
    expect(storeClosed()).toBe(0)
  })

  it('a non-editor sees the fixed sentence as a toast and NO box [an override offered to someone the database will refuse]', () => {
    render(<Harness blocked={nonEditor} />)
    fireEvent.click(screen.getByText('go'))
    expect(screen.queryByLabelText('Reason for override')).toBeNull()
    expect(toast.error).toHaveBeenCalledWith(SENTENCE, expect.anything())
    expect(licenceRetry).not.toHaveBeenCalled()
  })

  it('a caller with no retry closure also gets the toast, never an empty box [a prompt that cannot run anything]', () => {
    render(<Harness blocked={editor} retry={false} />)
    fireEvent.click(screen.getByText('go'))
    expect(screen.queryByLabelText('Reason for override')).toBeNull()
    expect(toast.error).toHaveBeenCalled()
  })

  it('a reason over 500 characters keeps the confirm disabled [the 1-500 bound]', async () => {
    render(<Harness blocked={editor} />)
    fireEvent.click(screen.getByText('go'))
    await dialog()
    fireEvent.change(screen.getByLabelText('Reason for override'), { target: { value: 'x'.repeat(501) } })
    expect(await dialogBtn('Complete with this reason')).toBeDisabled()
  })

  it('cancelling runs nothing and says nothing was changed [a dismissed prompt still re-running the action]', async () => {
    render(<Harness blocked={editor} />)
    fireEvent.click(screen.getByText('go'))
    await dialog()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Nothing was changed.', expect.anything()))
    expect(licenceRetry).not.toHaveBeenCalled()
  })
})

function storeClosed(): number { return storeConfirm.mock.calls.length }
