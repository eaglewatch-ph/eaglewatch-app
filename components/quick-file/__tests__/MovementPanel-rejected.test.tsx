// adminSubmitMovement / createAOLikeMovement no longer revalidatePath(), and an action
// REJECTS on a network drop / deploy even after it wrote. QuickFileModal's repaint only runs
// from onSubmitted, which a rejected filing never reaches — so MovementPanel itself must catch
// the rejection on each of its three submit paths (typed form, AO-like, generic): show the
// connection message, refresh exactly once, and stay open (no success toast, no onSubmitted,
// no close), leaving the form re-submittable.
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

const breadcrumb = vi.hoisted(() => vi.fn())
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

const actions = vi.hoisted(() => ({
  adminSubmitMovement: vi.fn(),
  createAOLikeMovement: vi.fn(),
  submitGuardMovement: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  adminSubmitMovement: actions.adminSubmitMovement,
  createAOLikeMovement: actions.createAOLikeMovement,
}))
vi.mock('@/app/dashboard/supervisors-portal/roster/movement-actions', () => ({
  submitGuardMovement: actions.submitGuardMovement,
}))

// The AO branch loads SIC options from Supabase on mount.
vi.mock('@/lib/supabase/client', () => {
  const q: Record<string, unknown> = {}
  for (const m of ['from', 'select', 'in', 'order']) q[m] = () => q
  q.then = (cb: (r: { data: unknown[] }) => void) => cb({ data: [] })
  return { createClient: () => q }
})
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-05' }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/lib/movements/DuplicateMovementWarning', () => ({ default: () => null }))
vi.mock('@/components/training/TrainingEligibilityWarning', () => ({ default: () => null }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))
vi.mock('@/components/deployment/FileForGuardModal', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
// Stand-in for a typed form: submits like the real ones (await onSubmit(fd), show res.error).
function StubTypedForm({ onSubmit }: { onSubmit: (fd: FormData) => Promise<{ ok: boolean; error?: string }> }) {
  const [err, setErr] = useState<string | null>(null)
  return (
    <div>
      <button onClick={async () => {
        const res = await onSubmit(new FormData())
        if (!res.ok) setErr(res.error ?? 'Failed')
      }}>typed-submit</button>
      {err && <p>{err}</p>}
    </div>
  )
}
vi.mock('@/lib/movements/form-registry', () => ({
  MOVEMENT_FORM_REGISTRY: { on_sick_leave: (props: Parameters<typeof StubTypedForm>[0]) => StubTypedForm(props) },
}))

import MovementPanel from '../MovementPanel'

const MSG = 'Filing failed — check your connection and try again.'
const guard = {
  id: 'g1', full_name: 'Dela Cruz, Juan', guard_code: 'G-1', guard_position: 'SG',
  detachment_id: 'd1', photo_url: null,
} as never

const onSubmitted = vi.fn()
const onClose = vi.fn()

function panel(audience: 'admin' | 'supervisor', initialType: string) {
  render(
    <MovementPanel userId="u1"
      guard={guard}
      audience={audience}
      viewerIsAdmin={audience === 'admin'}
      detachments={[{ id: 'd1', name: 'Alpha' }]}
      initialType={initialType}
      onClose={onClose}
      onSubmitted={onSubmitted}
      toggle={null}
    />,
  )
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  for (const f of [refresh, breadcrumb, toast.success, toast.error, toast.warning, toast.dismiss, onSubmitted, onClose, ...Object.values(actions)]) f.mockReset()
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
})
afterEach(() => { cleanup(); resetSafeRefresh() })

async function expectStayedOpenAndRepainted() {
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  expect(onSubmitted).not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
  expect(toast.success).not.toHaveBeenCalled()
}

describe('MovementPanel — a rejected filing', () => {
  it.each([
    ['admin', 'adminSubmitMovement'],
    ['supervisor', 'submitGuardMovement'],
  ] as const)('typed form (%s): message in the form error slot, one refresh, stays open', async (audience, action) => {
    actions[action].mockRejectedValue(new Error('network'))
    panel(audience, 'on_sick_leave')
    fireEvent.click(screen.getByText('typed-submit'))
    expect(await screen.findByText(MSG)).toBeTruthy()
    expect(actions[action]).toHaveBeenCalledTimes(1)
    await expectStayedOpenAndRepainted()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'quick-file:typed')
    // Re-submittable: a second attempt reaches the action again.
    await act(async () => { fireEvent.click(screen.getByText('typed-submit')) })
    await waitFor(() => expect(actions[action]).toHaveBeenCalledTimes(2))
  })

  it('AO-like branch: message shown, one refresh, buttons re-enabled', async () => {
    actions.createAOLikeMovement.mockRejectedValue(new Error('network'))
    panel('admin', 'assignment_order')
    fireEvent.click(screen.getByRole('button', { name: 'Save & Print' }))
    expect(await screen.findByText(MSG)).toBeTruthy()
    expect(actions.createAOLikeMovement).toHaveBeenCalledTimes(1)
    await expectStayedOpenAndRepainted()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'quick-file:ao-like')
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save & Print' }) as HTMLButtonElement).disabled).toBe(false))
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it.each([
    ['admin', 'adminSubmitMovement'],
    ['supervisor', 'submitGuardMovement'],
  ] as const)('generic branch (%s): message shown, one refresh, Submit re-enabled', async (audience, action) => {
    actions[action].mockRejectedValue(new Error('network'))
    panel(audience, 'resigned')
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(await screen.findByText(MSG)).toBeTruthy()
    expect(actions[action]).toHaveBeenCalledTimes(1)
    await expectStayedOpenAndRepainted()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'quick-file:generic')
    await waitFor(() => expect((screen.getByRole('button', { name: 'Submit' }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('a returned error (no rejection) does not refresh here — QuickFileModal owns that repaint', async () => {
    actions.adminSubmitMovement.mockResolvedValue({ ok: false, error: 'Dates overlap' })
    panel('admin', 'resigned')
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(await screen.findByText('Dates overlap')).toBeTruthy()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('typed form rejected with the server unreachable: no router.refresh, the connection toast is shown, the fixed failure text stays', async () => {
    ping.setReachable(false)
    actions.adminSubmitMovement.mockRejectedValue(new Error('network'))
    panel('admin', 'on_sick_leave')
    fireEvent.click(screen.getByText('typed-submit'))
    expect(await screen.findByText(MSG)).toBeTruthy()
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('your changes are still here'), expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID }))
    expect(toast.error).not.toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(onSubmitted).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })
})

// A throw in a SUCCESS handler (toast / onSubmitted / onClose) comes after a completed
// filing. It must not be mistaken for a rejected action: no "Filing failed" message, no
// extra refresh (onSubmitted owns the repaint on success; this panel adds none).
describe('MovementPanel — a throw after a successful filing is not a rejected filing', () => {
  const realListeners = process.listeners('unhandledRejection')
  // The stray throw reaches us by one of two paths: an unhandled rejection (typed form: the
  // throw is inside an async onClick) or, for a throw inside startTransition's async callback,
  // a window 'error' event (React re-reports it; vitest forwards that to process
  // 'uncaughtException' unless a page listener exists). Only THIS test's own error is swallowed —
  // any other error passes through untouched and still fails the run.
  const EXPECTED = 'parent blew up'
  const thrown: unknown[] = []
  const prevented: boolean[] = [] // defaultPrevented of each window error we took
  const isExpected = (e: unknown) => e instanceof Error && e.message === EXPECTED
  const onWindowError = (e: ErrorEvent) => {
    if (isExpected(e.error)) { e.preventDefault(); thrown.push(e.error); prevented.push(e.defaultPrevented) }
  }
  // Anything else is handed to the listeners vitest installed, so it still fails the run.
  const onRejection = (reason: unknown, promise: Promise<unknown>) => {
    if (isExpected(reason)) thrown.push(reason)
    else for (const l of realListeners) (l as (r: unknown, p: Promise<unknown>) => void)(reason, promise)
  }
  beforeEach(() => {
    thrown.length = 0
    prevented.length = 0
    boomed.length = 0
    window.addEventListener('error', onWindowError)
    process.removeAllListeners('unhandledRejection')
    process.on('unhandledRejection', onRejection)
  })
  afterEach(() => {
    window.removeEventListener('error', onWindowError)
    process.removeAllListeners('unhandledRejection')
    for (const l of realListeners) process.on('unhandledRejection', l as never)
  })
  // Non-vacuous: the stray throw really happened and was caught by one of the two listeners.
  // A window error must also have been preventDefault()ed, or vitest forwards it as uncaught.
  // The test's OWN stray throw: boom() records the exact Error instance it throws, and the listeners must have
  // received THAT instance (not merely some error with the same message) — and nothing else.
  const boomed: Error[] = []
  const expectThrowSwallowed = () => {
    expect(boomed).toHaveLength(1)
    expect(thrown.length).toBeGreaterThan(0)
    expect(thrown.every((e) => e === boomed[0])).toBe(true)
    expect(prevented.every(Boolean)).toBe(true)
  }
  const boom = () => { const err = new Error(EXPECTED); boomed.push(err); throw err }
  // WAIT until a listener has observed the throw — never a fixed settle, and never inside act(). A throw in startTransition's
  // async callback is re-thrown by React as a render error once its scheduler task runs: outside act() that is a window
  // 'error' event (our listener); inside an act() scope it is queued and re-thrown by act() itself, past the listeners.
  // The old `act(async () => setTimeout 0)` therefore failed intermittently with the expected error itself, depending on
  // whether the scheduler task ran before or inside that act scope. waitFor is not an act scope.
  const settle = () => waitFor(() => expect(thrown.length).toBeGreaterThan(0))

  it('typed form: onSubmitted throws after ok → no "Filing failed", no refresh, no rejection breadcrumb', async () => {
    actions.adminSubmitMovement.mockResolvedValue({ ok: true, id: 'm1' })
    onSubmitted.mockImplementation(boom)
    panel('admin', 'on_sick_leave')
    fireEvent.click(screen.getByText('typed-submit'))
    await waitFor(() => expect(onSubmitted).toHaveBeenCalledTimes(1))
    await settle()
    expectThrowSwallowed()
    expect(screen.queryByText(MSG)).toBeNull()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('AO-like: onSubmitted throws after ok → no "Filing failed", no refresh, no rejection breadcrumb', async () => {
    actions.createAOLikeMovement.mockResolvedValue({ ok: true, id: 'm1' })
    onSubmitted.mockImplementation(boom)
    panel('admin', 'assignment_order')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmitted).toHaveBeenCalledTimes(1))
    await settle()
    expectThrowSwallowed()
    expect(screen.queryByText(MSG)).toBeNull()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('generic: toast throws after ok → no "Filing failed", no refresh, no rejection breadcrumb', async () => {
    actions.adminSubmitMovement.mockResolvedValue({ ok: true, id: 'm1' })
    toast.success.mockImplementation(boom)
    panel('admin', 'resigned')
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    await settle()
    expectThrowSwallowed()
    expect(screen.queryByText(MSG)).toBeNull()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })
})

// The expired-licence duty block: a refusal a Deployment editor may override opens the reason box on every admin submit path.
// The box is the only way the reason travels, and it is asked only when the server said so.
describe('MovementPanel — the licence reason box', () => {
  const SENTENCE = 'Licence expired on 5 Mar 2026'
  const refusal = (canOverride: boolean) => ({ ok: false, error: SENTENCE, licenceBlocked: { state: 'expired', date: '2026-03-05', canOverride } })
  const paths = [
    ['typed form', 'on_sick_leave', 'adminSubmitMovement', () => screen.getByText('typed-submit')],
    ['AO-like', 'assignment_order', 'createAOLikeMovement', () => screen.getByRole('button', { name: 'Save & Print' })],
    ['generic', 'resigned', 'adminSubmitMovement', () => screen.getByRole('button', { name: 'Submit' })],
  ] as const
  // The reason key as each call SAW it (the form data is a copy, but read at call time anyway).
  const seen: Array<FormDataEntryValue | null> = []
  const answer = (action: keyof typeof actions, ...replies: unknown[]) => {
    seen.length = 0
    const queue = [...replies]
    actions[action].mockImplementation(async (fd: FormData) => { seen.push(fd.get('licenceOverrideReason')); return queue.shift() })
  }

  it.each(paths)('%s: the editor gets the box, and only its confirm re-sends the trimmed reason [reason dropped; sent unasked]', async (_n, type, action, button) => {
    answer(action, refusal(true), { ok: true, id: 'm1' })
    panel('admin', type)
    fireEvent.click(button())
    const dlg = await dialog()
    expect(dlg.textContent).toContain(SENTENCE)
    expect(actions[action]).toHaveBeenCalledTimes(1)
    expect(seen).toEqual([null])
    fireEvent.change(screen.getByLabelText('Reason for override'), { target: { value: '  renewal filed at the office  ' } })
    const confirmBtn = await dialogBtn('Complete with this reason')
    await waitFor(() => expect(confirmBtn).toBeEnabled())
    fireEvent.click(confirmBtn)
    await waitFor(() => expect(onSubmitted).toHaveBeenCalledWith({ ok: true, id: 'm1' }))
    expect(seen).toEqual([null, 'renewal filed at the office'])
    expect(toast.success).toHaveBeenCalledTimes(1)
  })

  it.each(paths)('%s: a refusal nobody may override shows the sentence and NO box [box shown to everyone]', async (_n, type, action, button) => {
    answer(action, refusal(false))
    panel('admin', type)
    fireEvent.click(button())
    expect(await screen.findByText(SENTENCE)).toBeTruthy()
    expect(screen.queryByLabelText('Reason for override')).toBeNull()
    expect(actions[action]).toHaveBeenCalledTimes(1)
    expect(onSubmitted).not.toHaveBeenCalled()
  })

  it('Cancel on the box sends nothing more and leaves the sentence in the form [filed without the confirm]', async () => {
    answer('adminSubmitMovement', refusal(true))
    panel('admin', 'on_sick_leave')
    fireEvent.click(screen.getByText('typed-submit'))
    await dialog()
    fireEvent.click(await dialogBtn('Cancel'))
    expect(await screen.findByText(SENTENCE)).toBeTruthy()
    expect(actions.adminSubmitMovement).toHaveBeenCalledTimes(1)
    expect(onSubmitted).not.toHaveBeenCalled()
  })

  it.each(paths.filter(([n]) => n !== 'AO-like'))('%s: a report-mode filing is toasted as a warning beside the success, with no box', async (_n, type, action, button) => {
    answer(action, { ok: true, id: 'm1', licenceWarning: { state: 'expired', date: '2026-03-05' } })
    panel('admin', type)
    fireEvent.click(button())
    await waitFor(() => expect(onSubmitted).toHaveBeenCalledTimes(1))
    expect(toast.warning).toHaveBeenCalledWith('Licence expired on 5 Mar 2026 — filed anyway (report mode).', expect.anything())
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(screen.queryByLabelText('Reason for override')).toBeNull()
  })
})
