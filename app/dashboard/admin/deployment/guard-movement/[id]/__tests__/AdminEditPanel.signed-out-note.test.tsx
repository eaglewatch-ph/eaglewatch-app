import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

// #2291: a signed-out rejection's note is the ONLY instruction (sign in again in a new tab, then try again), so the
// typed-fields saves must not auto-clear it after 3 s; any other rejection keeps today's 3 s clear.

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), message: vi.fn(), dismiss: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

const mocks = vi.hoisted(() => ({
  updateMovementReport: vi.fn(),
  updateMovementTypedFields: vi.fn(),
  dispatchMovementTransition: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  updateMovementReport: mocks.updateMovementReport,
  updateMovementTypedFields: mocks.updateMovementTypedFields,
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/transition-dispatch', () => ({
  dispatchMovementTransition: mocks.dispatchMovementTransition,
}))
// Stub typed form: its Save button hands the panel an (empty) FormData, like the real forms.
vi.mock('@/lib/movements/form-registry', () => ({
  MOVEMENT_FORM_REGISTRY: {
    on_sick_leave: (props: { onSubmit: (fd: FormData) => Promise<{ ok: boolean; error?: string }> }) => (
      <button type="button" onClick={() => void props.onSubmit(new FormData())}>
        Typed save
      </button>
    ),
  },
}))

import AdminEditPanel from '../AdminEditPanel'

const audit = {
  submittedAt: '2026-10-01T00:00:00Z', submittedByName: 'Sup', submittedByIsAdmin: false,
  reviewedAt: null, reviewedByName: null, reviewedByIsAdmin: false,
  editedAt: null, editedByName: null, editedByIsAdmin: false,
}

function renderPanel(movement_type: 'on_sick_leave' | 'resigned') {
  return render(
    <AdminEditPanel userId="u1"
      id="m1"
      initial={{
        movement_type, detachment_id: 'd1', effective_date: '2026-10-01', expected_return: null,
        notes: null, reviewer_notes: null, review_status: 'pending', applied_to_status: false,
      }}
      fullRow={{ guard_id: 'g1', movement_type }}
      detachments={[{ id: 'd1', name: 'Det 1' }]}
      guardMeta={{ full_name: 'G One', guard_code: 'G1', position: 'SG', status: 'on_duty' }}
      supervisorName="Sup"
      createdAt="2026-10-01T00:00:00Z"
      audit={audit}
    />,
  )
}
const click = (name: string | RegExp) => act(async () => { fireEvent.click(screen.getByRole('button', { name })) })
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms) })
const ORDINARY = /Save failed — check your connection and try again/

const paths = [
  { label: 'typed-fields save (exit details)', type: 'resigned' as const, button: /Save exit details/ },
  { label: 'typed-form submit', type: 'on_sick_leave' as const, button: 'Typed save' },
]

beforeEach(() => {
  vi.useFakeTimers()
  stubPing()
  refresh.mockReset()
  for (const f of Object.values(toast)) f.mockReset()
  mocks.updateMovementTypedFields.mockReset()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe.each(paths)('AdminEditPanel $label rejection', ({ type, button }) => {
  it('signed out: the note is still shown after the 3 s auto-clear would have run', async () => {
    mocks.updateMovementTypedFields.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    renderPanel(type)
    await click(button)
    expect(screen.getByText(SIGNED_OUT_NOTE)).toBeInTheDocument()
    await advance(3500)
    expect(screen.getByText(SIGNED_OUT_NOTE)).toBeInTheDocument()
    await advance(10_000)
    expect(screen.getByText(SIGNED_OUT_NOTE)).toBeInTheDocument()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('ordinary rejection: the message still clears after 3 s', async () => {
    mocks.updateMovementTypedFields.mockRejectedValue(new Error('network down'))
    renderPanel(type)
    await click(button)
    expect(screen.getByText(ORDINARY)).toBeInTheDocument()
    await advance(3500)
    expect(screen.queryByText(ORDINARY)).toBeNull()
  })
})
