// Another account signed in on the same phone while a quick-file panel opened by the first account stayed mounted
// (QuickFileModal's differentAccount). Nothing may be SENT from that panel (the server action would run on the new
// account's cookie and file the first account's entries as the new account) and nothing typed may be AUTOSAVED under the
// first account's latched id. Signed out (no account at all) is different: Submit stays available there.
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))

const actions = vi.hoisted(() => ({
  adminSubmitMovement: vi.fn(),
  createAOLikeMovement: vi.fn(),
  submitGuardMovement: vi.fn(),
  requestAction: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  adminSubmitMovement: actions.adminSubmitMovement,
  createAOLikeMovement: actions.createAOLikeMovement,
}))
vi.mock('@/app/dashboard/supervisors-portal/roster/movement-actions', () => ({ submitGuardMovement: actions.submitGuardMovement }))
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
vi.mock('@/components/admin/queue-page/GuardThumbnail', () => ({ default: () => null }))
vi.mock('@/components/quick-file/Doc201FilingCallout', () => ({ default: () => null }))
vi.mock('@/components/deployment/FileForGuardModal', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/components/guard-requests/RequestTypeTiles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/guard-requests/RequestTypeTiles')>()),
  useConsecDoPolicy: () => true,
}))

import FormShell from '@/app/dashboard/admin/deployment/guard-movement/forms/shared/FormShell'
import RequestFormShell from '@/components/guard-requests/forms/RequestFormShell'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'

// A typed movement form as the real ones are built: FormShell + a controlled draft keyed on the panel's userId, submitting
// through the panel's onSubmit and clearing its draft afterwards.
function StubTypedMovementForm({ userId, onSubmit }: { userId: string; onSubmit: (fd: FormData) => Promise<{ ok: boolean; error?: string }> }) {
  const [text, setText] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const { clear } = useControlledDraft({ text }, { storageKey: `ew:draft:v1:typed-movement:${userId}`, debounceMs: 10 })
  return (
    <FormShell movementType="on_sick_leave" guardName="G" pending={false} errorMessage={err} onClose={() => {}}
      tabs={[{ key: 'main', label: 'Main', body: <input aria-label="typed" value={text} onChange={(e) => setText(e.target.value)} /> }]}
      onSubmit={async () => {
        const res = await onSubmit(new FormData())
        if (res.ok) clear()
        else setErr(res.error ?? 'Failed')
      }}
    />
  )
}
vi.mock('@/lib/movements/form-registry', () => ({
  MOVEMENT_FORM_REGISTRY: { on_sick_leave: (p: Parameters<typeof StubTypedMovementForm>[0]) => StubTypedMovementForm(p) },
}))

function StubRequestForm({ userId }: { userId: string }) {
  const [text, setText] = useState('')
  const { clear } = useControlledDraft({ text }, { storageKey: `ew:draft:v1:request:${userId}`, debounceMs: 10 })
  return (
    <RequestFormShell title="T" step={1} requestType="vacation_leave" guardId="g1" guardName="G" guardCode="c" detachmentLabel="d"
      onClose={() => {}} pending={false} error={null}
      onSubmit={() => { actions.requestAction(text); clear() }}
    >{{ request: <input aria-label="typed" value={text} onChange={(e) => setText(e.target.value)} />, detachment: null, guard: null, recommend: null }}</RequestFormShell>
  )
}
vi.mock('@/components/guard-requests/forms/RequestVacationLeaveForm', () => ({ default: (p: { userId: string }) => StubRequestForm(p) }))
vi.mock('@/components/guard-requests/forms/RequestSwapDayOffForm', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/RequestConsecutiveDayOffForm', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/RequestTransferForm', () => ({ default: () => null }))

import MovementPanel from '../MovementPanel'
import RequestPanel from '../RequestPanel'
import QuickFileModal from '../QuickFileModal'
import type { QuickFileRequestInput } from '../types'

const guard = {
  id: 'g1', full_name: 'Dela Cruz, Juan', guard_code: 'G-1', guard_position: 'SG', status: 'on_duty',
  detachment_id: 'd1', photo_url: null, position: 'SG',
} as never
const DRAFT_MOVEMENT = 'ew:draft:v1:typed-movement:u1'
const DRAFT_REQUEST = 'ew:draft:v1:request:u1'
const SAVED = (key: string) => { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw).data : null }

beforeEach(() => { localStorage.clear(); for (const f of Object.values(actions)) f.mockReset() })
afterEach(cleanup)

const movementPanel = (initialType: string, submitLocked?: boolean) => render(
  <MovementPanel userId="u1" guard={guard} audience="admin" viewerIsAdmin detachments={[{ id: 'd1', name: 'Alpha' }]}
    initialType={initialType} submitLocked={submitLocked} onClose={vi.fn()} onSubmitted={vi.fn()} toggle={null} />,
)

describe('MovementPanel submitLocked: typed form (FormShell)', () => {
  it('the Submit button is disabled + aria-disabled, and clicking it never reaches the action', () => {
    movementPanel('on_sick_leave', true)
    const submit = screen.getByRole('button', { name: 'Submit Guard Movement' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    expect(submit.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(submit)
    expect(actions.adminSubmitMovement).not.toHaveBeenCalled()
  })

  it('an Enter key or a form-level submit event inside the panel never reaches the action', () => {
    movementPanel('on_sick_leave', true)
    const input = screen.getByLabelText('typed')
    fireEvent.submit(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyUp(input, { key: 'Enter' })
    expect(actions.adminSubmitMovement).not.toHaveBeenCalled()
    expect(actions.submitGuardMovement).not.toHaveBeenCalled()
  })

  it('unlocked: Submit is enabled and reaches the action', async () => {
    actions.adminSubmitMovement.mockResolvedValue({ ok: true, id: 'm1' })
    movementPanel('on_sick_leave', false)
    const submit = screen.getByRole('button', { name: 'Submit Guard Movement' }) as HTMLButtonElement
    expect(submit.disabled).toBe(false)
    fireEvent.click(submit)
    await waitFor(() => expect(actions.adminSubmitMovement).toHaveBeenCalledTimes(1))
  })

  it('the panel-level typed onSubmit refuses by itself when the lock is on (a form that skips the shell guard)', async () => {
    let captured: ((fd: FormData) => Promise<{ ok: boolean; error?: string }>) | null = null
    const { MOVEMENT_FORM_REGISTRY } = await import('@/lib/movements/form-registry')
    const original = MOVEMENT_FORM_REGISTRY.on_sick_leave
    ;(MOVEMENT_FORM_REGISTRY as Record<string, unknown>).on_sick_leave = (p: { onSubmit: typeof captured }) => { captured = p.onSubmit; return null }
    try {
      movementPanel('on_sick_leave', true)
      const res = await captured!(new FormData())
      expect(res.ok).toBe(false)
      expect(res.error).toMatch(/different account/i)
      expect(actions.adminSubmitMovement).not.toHaveBeenCalled()
      expect(actions.submitGuardMovement).not.toHaveBeenCalled()
    } finally {
      ;(MOVEMENT_FORM_REGISTRY as Record<string, unknown>).on_sick_leave = original
    }
  })
})

describe('MovementPanel submitLocked: AO-like and generic bodies', () => {
  it('AO-like: Save and Save & Print are disabled and never reach the action', () => {
    movementPanel('assignment_order', true)
    for (const name of ['Save', 'Save & Print']) {
      const b = screen.getByRole('button', { name }) as HTMLButtonElement
      expect(b.disabled).toBe(true)
      expect(b.getAttribute('aria-disabled')).toBe('true')
      fireEvent.click(b)
    }
    expect(actions.createAOLikeMovement).not.toHaveBeenCalled()
  })

  it('generic: Submit is disabled and never reaches the action', () => {
    movementPanel('resigned', true)
    const b = screen.getByRole('button', { name: 'Submit' }) as HTMLButtonElement
    expect(b.disabled).toBe(true)
    expect(b.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(b)
    expect(actions.adminSubmitMovement).not.toHaveBeenCalled()
  })

  it('generic and AO-like: unlocked buttons are enabled', () => {
    const { unmount } = movementPanel('resigned', false)
    expect((screen.getByRole('button', { name: 'Submit' }) as HTMLButtonElement).disabled).toBe(false)
    unmount()
    movementPanel('assignment_order', false)
    expect((screen.getByRole('button', { name: 'Save & Print' }) as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('RequestPanel submitLocked (RequestFormShell)', () => {
  const requestPanel = (submitLocked?: boolean) => render(
    <RequestPanel userId="u1" guard={{ ...(guard as object), detachment_id: 'd1' } as never} submitLocked={submitLocked}
      onClose={() => {}} onSubmitted={() => {}} toggle={null} />,
  )

  it('locked: Submit is disabled + aria-disabled and a click never reaches the form submit', () => {
    requestPanel(true)
    const b = screen.getByRole('button', { name: 'Submit Request to Admin' }) as HTMLButtonElement
    expect(b.disabled).toBe(true)
    expect(b.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(b)
    fireEvent.submit(screen.getByLabelText('typed'))
    fireEvent.keyDown(screen.getByLabelText('typed'), { key: 'Enter' })
    expect(actions.requestAction).not.toHaveBeenCalled()
  })

  it('unlocked: Submit works', () => {
    requestPanel(false)
    const b = screen.getByRole('button', { name: 'Submit Request to Admin' }) as HTMLButtonElement
    expect(b.disabled).toBe(false)
    fireEvent.click(b)
    expect(actions.requestAction).toHaveBeenCalledTimes(1)
  })
})

describe('QuickFileModal: a different account signs in on the same phone', () => {
  const req = (over: Partial<QuickFileRequestInput> = {}): QuickFileRequestInput =>
    ({ kind: 'request', audience: 'admin', scope: { mode: 'admin' }, guard, ...over })
  const submitBtn = () => screen.getByRole('button', { name: 'Submit Request to Admin' }) as HTMLButtonElement

  it('request: Submit locks, autosave pauses (also for a timer queued before the switch), and both come back when u1 signs back in', async () => {
    const { rerender } = render(<QuickFileModal userId="u1" req={req()} onClose={vi.fn()} />)
    expect(submitBtn().disabled).toBe(false)
    // typed under u1, a debounce timer is queued, then u2 signs in before it fires
    fireEvent.change(screen.getByLabelText('typed'), { target: { value: 'u1 typed this' } })
    rerender(<QuickFileModal userId="u2" req={req()} onClose={vi.fn()} />)
    expect(submitBtn().disabled).toBe(true)
    expect(submitBtn().getAttribute('aria-disabled')).toBe('true')
    fireEvent.change(screen.getByLabelText('typed'), { target: { value: 'typed during the u2 session' } })
    fireEvent.click(submitBtn())
    await new Promise((r) => setTimeout(r, 120)) // well past the 10 ms debounce
    expect(actions.requestAction).not.toHaveBeenCalled()
    expect(SAVED(DRAFT_REQUEST)).toBeNull()
    // u1 signs back in: the lock lifts
    rerender(<QuickFileModal userId="u1" req={req()} onClose={vi.fn()} />)
    expect(submitBtn().disabled).toBe(false)
    fireEvent.change(screen.getByLabelText('typed'), { target: { value: 'back as u1' } })
    await waitFor(() => expect(SAVED(DRAFT_REQUEST)).toEqual({ text: 'back as u1' }))
    fireEvent.click(submitBtn())
    expect(actions.requestAction).toHaveBeenCalledWith('back as u1')
  })

  it('request: signed out (no account) keeps Submit and autosave', async () => {
    const { rerender } = render(<QuickFileModal userId="u1" req={req()} onClose={vi.fn()} />)
    rerender(<QuickFileModal signedOut req={req()} onClose={vi.fn()} />)
    expect(submitBtn().disabled).toBe(false)
    fireEvent.change(screen.getByLabelText('typed'), { target: { value: 'typed while signed out' } })
    await waitFor(() => expect(SAVED(DRAFT_REQUEST)).toEqual({ text: 'typed while signed out' }))
    fireEvent.click(submitBtn())
    expect(actions.requestAction).toHaveBeenCalledWith('typed while signed out')
  })

  it('movement (typed form): a switch to u2 keeps u1\'s stored draft intact, even though a submit was attempted', async () => {
    actions.adminSubmitMovement.mockResolvedValue({ ok: true, id: 'm1' })
    const { rerender } = render(<QuickFileModal userId="u1" req={req({ kind: 'movement', prefillType: 'on_sick_leave' })} onClose={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('typed'), { target: { value: 'u1 half-typed' } })
    await waitFor(() => expect(SAVED(DRAFT_MOVEMENT)).toEqual({ text: 'u1 half-typed' }))
    rerender(<QuickFileModal userId="u2" req={req({ kind: 'movement', prefillType: 'on_sick_leave' })} onClose={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('typed'), { target: { value: 'typed during the u2 session' } })
    fireEvent.click(screen.getByRole('button', { name: 'Submit Guard Movement' }))
    await new Promise((r) => setTimeout(r, 120))
    expect(actions.adminSubmitMovement).not.toHaveBeenCalled()
    expect(SAVED(DRAFT_MOVEMENT)).toEqual({ text: 'u1 half-typed' })
  })
})
