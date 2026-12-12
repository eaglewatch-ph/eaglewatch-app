import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { DmcPoolGuard } from '@/lib/dmc/guard-pool'

// Contract: onClose is a PURE close (never refreshes); onChanged means "server data
// changed, parent refresh". Success -> onChanged then onClose. A free-text add whose outcome is
// uncertain ({ partial: true }) repaints but stays open. onNotice (optional) is the parent's
// message line: only a free-text add that was already on the DMC uses it.

const mocks = vi.hoisted(() => ({
  addGuardToDmc: vi.fn(),
  addFreeTextGuardToDmc: vi.fn(),
}))
vi.mock('@/lib/dmc-add-guard', () => ({
  addGuardToDmc: mocks.addGuardToDmc,
  addFreeTextGuardToDmc: mocks.addFreeTextGuardToDmc,
}))
vi.mock('@/lib/dmc/lookup-out-guards', () => ({ lookupUnaddableGuards: vi.fn(async () => []) }))

import AddGuardToDmcModal from '@/components/reports/AddGuardToDmcModal'

const pool: DmcPoolGuard[] = [
  { id: 'g-1', fullName: 'Maria Santos', guardCode: 'G001', detachmentId: 'det-1', detachmentName: 'Branch A', addability: 'on_duty', outTag: null },
]

function setup({ withNotice = true }: { withNotice?: boolean } = {}) {
  const calls: string[] = []
  const onNotice = vi.fn(() => { calls.push('notice') })
  const onClose = vi.fn(() => { calls.push('close') })
  const onChanged = vi.fn(() => { calls.push('changed') })
  render(
    <AddGuardToDmcModal
      detachmentId="det-1"
      detachmentName="Branch A"
      periodStart="2026-06-01"
      periodEnd="2026-06-15"
      clientGuardPool={pool}
      existingGuardIds={[]}
      onClose={onClose}
      onChanged={onChanged}
      onNotice={withNotice ? onNotice : undefined}
    />,
  )
  return { onClose, onChanged, onNotice, calls, user: userEvent.setup() }
}

async function switchToCustom(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Add custom name' }))
  await user.type(screen.getByPlaceholderText(/Juan Dela Cruz/), 'Juan Dela Cruz')
}

const submitBtn = () => screen.getByRole('button', { name: /Add to DMC|Adding/ })

describe('AddGuardToDmcModal — close vs changed', () => {
  beforeEach(() => { mocks.addGuardToDmc.mockReset(); mocks.addFreeTextGuardToDmc.mockReset() })
  afterEach(cleanup)

  it('Cancel closes without telling the parent anything changed', async () => {
    const { onClose, onChanged, user } = setup()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('the X button closes without telling the parent anything changed', async () => {
    const { onClose, onChanged, user } = setup()
    await user.click(screen.getByRole('button', { name: '×' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('Escape closes like Cancel: onClose once, onChanged never (no refresh)', async () => {
    const { onClose, onChanged, user } = setup()
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onChanged).not.toHaveBeenCalled()
    expect(mocks.addGuardToDmc).not.toHaveBeenCalled()
    expect(mocks.addFreeTextGuardToDmc).not.toHaveBeenCalled()
  })

  it('Escape closes from inside the free-text input without submitting, and other keys do not close', async () => {
    const { onClose, onChanged, user } = setup()
    await switchToCustom(user)
    await user.keyboard('{Enter}')
    expect(onClose).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onChanged).not.toHaveBeenCalled()
    expect(mocks.addFreeTextGuardToDmc).not.toHaveBeenCalled()
  })

  it('clicking the backdrop does not close (it could discard a typed name)', async () => {
    const { onClose, user } = setup()
    await user.click(screen.getByText('Add Guard to DMC').closest('.fixed') as HTMLElement)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('existing guard: calls the action with exactly 4 args, then onChanged before onClose', async () => {
    mocks.addGuardToDmc.mockResolvedValue({ success: true })
    const { onClose, onChanged, calls, user } = setup()
    await user.click(screen.getByRole('radio'))
    await user.click(submitBtn())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(mocks.addGuardToDmc).toHaveBeenCalledTimes(1)
    expect(mocks.addGuardToDmc.mock.calls[0]).toEqual(['det-1', 'g-1', '2026-06-01', '2026-06-15'])
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(calls).toEqual(['changed', 'close'])
  })

  it('existing guard refused: error shown, nothing changed, stays open', async () => {
    mocks.addGuardToDmc.mockResolvedValue({ error: 'Payroll period is closed — cannot add a guard to a locked DMC.' })
    const { onClose, onChanged, user } = setup()
    await user.click(screen.getByRole('radio'))
    await user.click(submitBtn())
    expect(await screen.findByText(/Payroll period is closed/)).toBeTruthy()
    await waitFor(() => expect(submitBtn()).toBeEnabled())
    expect(onChanged).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('free-text success: onChanged before onClose', async () => {
    mocks.addFreeTextGuardToDmc.mockResolvedValue({ success: true })
    const { onClose, onChanged, calls, user } = setup()
    await switchToCustom(user)
    await user.click(submitBtn())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(mocks.addFreeTextGuardToDmc).toHaveBeenCalledWith({
      detachmentId: 'det-1', displayName: 'Juan Dela Cruz', periodStart: '2026-06-01', periodEnd: '2026-06-15',
    })
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(calls).toEqual(['changed', 'close'])
  })

  it('free-text already on this DMC: tells the user (trimmed name), then repaints once and closes once', async () => {
    mocks.addFreeTextGuardToDmc.mockResolvedValue({ success: true, alreadyOnDmc: true })
    const { onClose, onChanged, onNotice, calls, user } = setup()
    await user.click(screen.getByRole('button', { name: 'Add custom name' }))
    await user.type(screen.getByPlaceholderText(/Juan Dela Cruz/), '  Juan Dela Cruz  ')
    await user.click(submitBtn())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(onNotice).toHaveBeenCalledTimes(1)
    expect(onNotice).toHaveBeenCalledWith('Juan Dela Cruz is already on this DMC.')
    expect(onChanged).toHaveBeenCalledTimes(1)
    // the notice is set before the parent repaints/closes
    expect(calls).toEqual(['notice', 'changed', 'close'])
  })

  it('free-text already on this DMC without onNotice: still repaints and closes, no throw', async () => {
    mocks.addFreeTextGuardToDmc.mockResolvedValue({ success: true, alreadyOnDmc: true })
    const { onClose, onChanged, calls, user } = setup({ withNotice: false })
    await switchToCustom(user)
    await user.click(submitBtn())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(calls).toEqual(['changed', 'close'])
  })

  it('a fresh free-text add never calls onNotice', async () => {
    mocks.addFreeTextGuardToDmc.mockResolvedValue({ success: true })
    const { onClose, onNotice, user } = setup()
    await switchToCustom(user)
    await user.click(submitBtn())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(onNotice).not.toHaveBeenCalled()
  })

  it('picking an existing guard never calls onNotice', async () => {
    mocks.addGuardToDmc.mockResolvedValue({ success: true })
    const { onClose, onNotice, user } = setup()
    await user.click(screen.getByRole('radio'))
    await user.click(submitBtn())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(onNotice).not.toHaveBeenCalled()
  })

  it('free-text partial failure: error shown, parent repaints, modal stays open', async () => {
    mocks.addFreeTextGuardToDmc.mockResolvedValue({ error: 'boom', partial: true })
    const { onClose, onChanged, user } = setup()
    await switchToCustom(user)
    await user.click(submitBtn())
    expect(await screen.findByText('boom')).toBeTruthy()
    await waitFor(() => expect(submitBtn()).toBeEnabled())
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
  })

  // A rejected action promise (network drop / deploy) may follow a write that landed, so:
  // visible error, ONE repaint, modal stays open, button usable again.
  it('free-text action REJECTS: error shown, onChanged once, stays open, retry possible', async () => {
    mocks.addFreeTextGuardToDmc.mockRejectedValueOnce(new Error('network down'))
    const { onClose, onChanged, user } = setup()
    await switchToCustom(user)
    await user.click(submitBtn())
    expect(await screen.findByText(/Add failed/)).toBeTruthy()
    await waitFor(() => expect(submitBtn()).toBeEnabled())
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()

    mocks.addFreeTextGuardToDmc.mockResolvedValueOnce({ success: true })
    await user.click(submitBtn())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(onChanged).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(/Add failed/)).toBeNull()
  })

  it('existing-guard action REJECTS: error shown, onChanged once, stays open', async () => {
    mocks.addGuardToDmc.mockRejectedValueOnce(new Error('network down'))
    const { onClose, onChanged, user } = setup()
    await user.click(screen.getByRole('radio'))
    await user.click(submitBtn())
    expect(await screen.findByText(/Add failed/)).toBeTruthy()
    await waitFor(() => expect(submitBtn()).toBeEnabled())
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('free-text refused before any write: error shown, no repaint, stays open', async () => {
    mocks.addFreeTextGuardToDmc.mockResolvedValue({ error: 'Payroll period is closed — cannot add a guard to a locked DMC.' })
    const { onClose, onChanged, user } = setup()
    await switchToCustom(user)
    await user.click(submitBtn())
    expect(await screen.findByText(/Payroll period is closed/)).toBeTruthy()
    await waitFor(() => expect(submitBtn()).toBeEnabled())
    expect(onChanged).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })
})
