// A NEW Sick/Emergency Leave files its day-one 3rd-day updates AFTER onSubmit resolves. If another account signs in on this
// device during that await (QuickFileToggleContext.submitLocked), the updates must not go out on the new account's cookie:
// the leave stays saved and the user is told how many were not logged.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect, useState } from 'react'

const fileThirdDayUpdate = vi.hoisted(() => vi.fn())
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), message: vi.fn() }))
vi.mock('sonner', () => ({ toast }))
vi.mock('../rbtd/decision-support-actions', () => ({ fileThirdDayUpdate }))
vi.mock('@/lib/movements/DuplicateMovementWarning', () => ({ default: () => null }))
// The auth cookie read the filing recheck uses: the signed-in account is u1 (the form's userId) until a test switches it.
const localSessionUser = vi.hoisted(() => vi.fn())
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser }))
// The real tab stages updates through a modal; this stand-in stages two directly via the form's own callback.
vi.mock('../shared/ScreeningCriteria', () => ({
  useScreeningCriteria: () => ({
    textedSupv: null, textedAt: '', textedPerson: '', calledSupv: null, calledAt: '', calledPerson: '', proofPresented: null,
    textedAttachment: { url: null }, calledAttachment: { url: null }, proofAttachment: { url: null },
    attachmentsPending: false, attachmentsHaveError: false,
  }),
  useThirdDayCount: () => 0,
  default: ({ config }: { config: { onAddPendingThirdDay?: (u: unknown) => void } }) => (
    <button type="button" onClick={() => {
      config.onAddPendingThirdDay?.({ reportDate: '2026-10-01', conditionUpdate: 'ok', contactedBy: 'x', attachmentUrl: null })
      config.onAddPendingThirdDay?.({ reportDate: '2026-10-02', conditionUpdate: 'ok', contactedBy: 'x', attachmentUrl: null })
    }}>stage updates</button>
  ),
}))

import SickLeaveForm from '../SickLeaveForm'
import EmergencyLeaveForm from '../EmergencyLeaveForm'
import { QuickFileToggleContext } from '../shared/quick-file-toggle-context'
import { TodayProvider } from '@/lib/datetime/today-context'

const GUARD = { id: 'g1', full_name: 'Test Guard', guard_code: 'G-1', guard_position: 'SG', detachment_id: 'd1' }
let setLockedState: (v: boolean) => void = () => {}
// The lock lands from inside the form's own async continuation, which already runs outside a test act() scope: switch the act
// environment off for the update (nested act() calls would overlap) and wait until React has committed it and refreshed the ref.
async function turnLockOn() {
  const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const prev = g.IS_REACT_ACT_ENVIRONMENT
  g.IS_REACT_ACT_ENVIRONMENT = false
  // From a timer, as a real sign-in event is: a setState made synchronously inside the form's transition would join it.
  setTimeout(() => setLockedState(true), 0)
  // Host's effect (which runs after the form's own, so the form's ref is current by then) marks the DOM: wait for that, not a delay.
  await waitFor(() => expect(screen.getByTestId('lock-seen').getAttribute('data-locked')).toBe('true'))
  g.IS_REACT_ACT_ENVIRONMENT = prev
}

function Host({ Form, tab, onSubmit }: { Form: typeof SickLeaveForm; tab: RegExp; onSubmit: () => Promise<{ ok: boolean; id?: string }> }) {
  const [locked, setLocked] = useState(false)
  setLockedState = setLocked
  useEffect(() => { document.querySelector('[data-testid="lock-seen"]')?.setAttribute('data-locked', String(locked)) })
  void tab
  return (
    <TodayProvider today="2026-10-01" nowMs={0}>
      <span data-testid="lock-seen" data-locked="false" />
      <QuickFileToggleContext.Provider value={{ node: null, panelProps: { id: 'p' }, submitLocked: locked }}>
        <Form guard={GUARD} detachments={[{ id: 'd1', name: 'D1' }]} audience="admin" onClose={vi.fn()} onSubmit={onSubmit} userId="u1" />
      </QuickFileToggleContext.Provider>
    </TodayProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  fileThirdDayUpdate.mockResolvedValue({ ok: true })
  localSessionUser.mockReturnValue({ kind: 'user', id: 'u1' })
})
afterEach(cleanup)

describe.each([
  ['SickLeaveForm', SickLeaveForm, /SL Screening/],
  ['EmergencyLeaveForm', EmergencyLeaveForm, /EL Screening/],
])('%s: the account lock turns on while the leave is being saved', (_name, Form, tab) => {
  async function fileWith(lockDuringSave: boolean, lockAfterFirstSend = false) {
    const onSubmit = vi.fn(async () => {
      if (lockDuringSave) await turnLockOn()
      return { ok: true, id: 'leave-1' }
    })
    if (lockAfterFirstSend) {
      fileThirdDayUpdate.mockImplementation(async () => { await turnLockOn(); return { ok: true } })
    }
    const { container } = render(<Host Form={Form} tab={tab} onSubmit={onSubmit} />)
    fireEvent.change(container.querySelectorAll('input[type="date"]')[1], { target: { value: '2026-10-05' } })
    fireEvent.click(screen.getByRole('button', { name: tab }))
    fireEvent.click(screen.getByRole('button', { name: 'stage updates' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit Guard Movement' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    return onSubmit
  }

  it('locked during the save: nothing is filed and the "not logged" toast shows', async () => {
    await fileWith(true)
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(fileThirdDayUpdate).not.toHaveBeenCalled()
    const msg = toast.error.mock.calls[0][0] as string
    expect(msg).toMatch(/Leave saved/)
    expect(msg).toMatch(/2 3rd-day updates were NOT logged/)
    expect(msg).toMatch(/another account signed in on this device/)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('locked after the first send: one is filed, the other is skipped, and both facts are told', async () => {
    await fileWith(false, true)
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(fileThirdDayUpdate).toHaveBeenCalledTimes(1)
    const msg = toast.error.mock.calls[0][0] as string
    expect(msg).toMatch(/1 3rd-day update was logged/)
    expect(msg).toMatch(/1 3rd-day update was NOT logged/)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('never locked: both are filed and the success toast shows', async () => {
    await fileWith(false)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 3rd-day updates logged.'))
    expect(fileThirdDayUpdate).toHaveBeenCalledTimes(2)
    expect(toast.error).not.toHaveBeenCalled()
  })
})

// Production lifecycle (issue #2028 review R1-B1): MovementPanel calls onClose() BEFORE it returns the successful onSubmit result,
// so the form is already unmounted while the filing loop runs and its own effect can no longer refresh the lock ref. The
// account change is then only visible in the auth cookie.
let hideForm: () => void = () => {}
function ClosingHost({ Form, onSubmit }: { Form: typeof SickLeaveForm; onSubmit: () => Promise<{ ok: boolean; id?: string }> }) {
  const [shown, setShown] = useState(true)
  hideForm = () => setShown(false)
  return (
    <TodayProvider today="2026-10-01" nowMs={0}>
      <QuickFileToggleContext.Provider value={{ node: null, panelProps: { id: 'p' }, submitLocked: false }}>
        {shown && <Form guard={GUARD} detachments={[{ id: 'd1', name: 'D1' }]} audience="admin" onClose={vi.fn()} onSubmit={onSubmit} userId="u1" />}
      </QuickFileToggleContext.Provider>
    </TodayProvider>
  )
}

describe.each([
  ['SickLeaveForm', SickLeaveForm, /SL Screening/],
  ['EmergencyLeaveForm', EmergencyLeaveForm, /EL Screening/],
])('%s: the form is closed before the filing loop runs', (_name, Form, tab) => {
  async function fileAfterClose(switchTo: { kind: string; id?: string }) {
    const onSubmit = vi.fn(async () => {
      // Like the real wrapper: close (unmount) first, then return the result.
      const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      const prev = g.IS_REACT_ACT_ENVIRONMENT
      g.IS_REACT_ACT_ENVIRONMENT = false
      setTimeout(() => hideForm(), 0)
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Submit Guard Movement' })).toBeNull())
      g.IS_REACT_ACT_ENVIRONMENT = prev
      return { ok: true, id: 'leave-1' }
    })
    fileThirdDayUpdate.mockImplementation(async () => { localSessionUser.mockReturnValue(switchTo); return { ok: true } })
    const { container } = render(<ClosingHost Form={Form} onSubmit={onSubmit} />)
    fireEvent.change(container.querySelectorAll('input[type="date"]')[1], { target: { value: '2026-10-05' } })
    fireEvent.click(screen.getByRole('button', { name: tab }))
    fireEvent.click(screen.getByRole('button', { name: 'stage updates' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit Guard Movement' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
  }

  it('another account signs in during the first send: the rest are not sent and the "not logged" toast shows', async () => {
    await fileAfterClose({ kind: 'user', id: 'u2' })
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(fileThirdDayUpdate).toHaveBeenCalledTimes(1)
    const msg = toast.error.mock.calls[0][0] as string
    expect(msg).toMatch(/1 3rd-day update was logged/)
    expect(msg).toMatch(/1 3rd-day update was NOT logged because another account signed in on this device/)
  })

  it('the cookie goes signed-out during the first send: that is not "another account", so the rest are still sent', async () => {
    await fileAfterClose({ kind: 'signed-out' })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 3rd-day updates logged.'))
    expect(fileThirdDayUpdate).toHaveBeenCalledTimes(2)
    expect(toast.error).not.toHaveBeenCalled()
  })
})
