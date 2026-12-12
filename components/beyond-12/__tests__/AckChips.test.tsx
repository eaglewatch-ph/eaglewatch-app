import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

const m = vi.hoisted(() => ({
  refresh: vi.fn(), toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }, crumb: vi.fn(), acknowledge: vi.fn(), reopen: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }))
vi.mock('sonner', () => ({ toast: m.toast }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: m.crumb }))
vi.mock('@/lib/beyond-12/actions', () => ({ acknowledgeBeyond12: m.acknowledge, reopenBeyond12: m.reopen }))
vi.mock('@/components/datetime/PhtDateTime', () => ({ PhtDateTime: ({ value }: { value: string }) => <span>{value}</span> }))

import AckChips from '../AckChips'
import { BEYOND_12_MESSAGES } from '@/lib/beyond-12/action-types'

const NONE = { at: null, name: null }
const UPDATED = '2026-11-15T01:00:00.123456+00:00'
function renderChips(over: Partial<React.ComponentProps<typeof AckChips>> = {}) {
  return render(
    <AckChips reportId="b-1" updatedAt={UPDATED} legacy={null} stage="final" deployment={NONE} manhour={NONE} canAck={[]} canReopen={false} {...over} />,
  )
}
const FIXED_TOAST = 'Acknowledge failed — check your connection and try again. It may already be acknowledged.'

beforeEach(() => { stubPing(); m.acknowledge.mockResolvedValue({ ok: true }); m.reopen.mockResolvedValue({ ok: true }) })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('AckChips acknowledge', () => {
  it('shows Acknowledge only for the departments given, and only at Final', () => {
    renderChips({ canAck: ['manhour'] })
    expect(screen.getByRole('button', { name: 'Acknowledge for Manhour' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Acknowledge for Post Deployment' })).toBeNull()
    cleanup()
    renderChips({ stage: 'initial', canAck: ['deployment', 'manhour'] })
    expect(screen.queryByRole('button', { name: /^Acknowledge/ })).toBeNull()
    expect(screen.getAllByText(/Waits for Final/)).toHaveLength(2)
  })

  it('sends the raw updated_at with the department', async () => {
    renderChips({ canAck: ['deployment'] })
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge for Post Deployment' }))
    await waitFor(() => expect(m.acknowledge).toHaveBeenCalledWith('b-1', 'deployment', UPDATED))
    await waitFor(() => expect(m.toast.success).toHaveBeenCalledWith('Post Deployment acknowledged.'))
  })

  it('a stale-report answer shows the message and refreshes the page once', async () => {
    m.acknowledge.mockResolvedValue({ error: BEYOND_12_MESSAGES.ackStale })
    renderChips({ canAck: ['deployment'] })
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge for Post Deployment' }))
    await waitFor(() => expect(m.toast.error).toHaveBeenCalledWith(BEYOND_12_MESSAGES.ackStale))
    await expectRefreshed(m.refresh, 1)
  })

  it('another returned error is shown without a refresh', async () => {
    m.acknowledge.mockResolvedValue({ error: 'Nope.' })
    renderChips({ canAck: ['deployment'] })
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge for Post Deployment' }))
    await waitFor(() => expect(m.toast.error).toHaveBeenCalledWith('Nope.'))
    await expectNotRefreshed(m.refresh)
  })

  it('a thrown error gives the fixed toast (never the error text), a breadcrumb and exactly one refresh', async () => {
    m.acknowledge.mockRejectedValue(new Error('secret internal detail'))
    renderChips({ canAck: ['deployment'] })
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge for Post Deployment' }))
    await waitFor(() => expect(m.toast.error).toHaveBeenCalledWith(FIXED_TOAST))
    expect(m.crumb).toHaveBeenCalledWith('action.rejected', 'beyond12:acknowledge')
    await expectRefreshed(m.refresh, 1)
    expect(m.toast.error).toHaveBeenCalledTimes(1)
  })
})

describe('AckChips reopen', () => {
  async function openReopen() {
    renderChips({ canReopen: true, deployment: { at: '2026-11-15T02:00:00Z', name: 'Synthetic A' }, manhour: { at: '2026-11-15T03:00:00Z', name: 'Synthetic B' } })
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }))
    await dialog()
    return screen.getByLabelText('Reason for reopening') as HTMLTextAreaElement
  }

  it('the confirm button stays disabled under 5 characters and the error is tied to the textarea', async () => {
    const box = await openReopen()
    expect(await dialogBtn('Reopen')).toBeDisabled()
    expect(box.getAttribute('aria-invalid')).toBeNull()
    fireEvent.change(box, { target: { value: ' ab ' } })
    expect(await dialogBtn('Reopen')).toBeDisabled()
    const note = screen.getByText(BEYOND_12_MESSAGES.reopenReason)
    expect(box.getAttribute('aria-invalid')).toBe('true')
    expect(box.getAttribute('aria-describedby')).toBe(note.id)
    fireEvent.click(await dialogBtn('Reopen'))
    expect(m.reopen).not.toHaveBeenCalled()
  })

  it('five characters enable it and the action gets the reason', async () => {
    const box = await openReopen()
    fireEvent.change(box, { target: { value: 'Wrong guard' } })
    expect(box.getAttribute('aria-invalid')).toBeNull()
    expect(screen.queryByText(BEYOND_12_MESSAGES.reopenReason)).toBeNull()
    fireEvent.click(await dialogBtn('Reopen'))
    await waitFor(() => expect(m.reopen).toHaveBeenCalledWith('b-1', 'Wrong guard'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })
})

describe('AckChips reopen reason limits', () => {
  it('caps the reason at 500 characters, counts it, and says who will see it', async () => {
    renderChips({ canReopen: true })
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }))
    await dialog()
    const box = screen.getByLabelText('Reason for reopening') as HTMLTextAreaElement
    expect(box.maxLength).toBe(500)
    expect(screen.getByText(/Every supervisor and admin who can open this report will see it/)).toBeTruthy()
    fireEvent.change(box, { target: { value: 'abcdef' } })
    expect(screen.getByText('6/500')).toBeTruthy()
  })
})
