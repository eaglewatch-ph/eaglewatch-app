import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

// One shared clear timer for the panel's message: an earlier "Saved" 3 s timeout must not wipe a newer
// persistent error, and the timer must die with the component (CI: "window is not defined" after teardown).

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

// A mock (not the real sonner): noteServerReached() dismisses by id, and the real dismiss schedules its own timer.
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

import AdminEditPanel from '../AdminEditPanel'

const audit = {
  submittedAt: '2026-10-01T00:00:00Z', submittedByName: 'Sup', submittedByIsAdmin: false,
  reviewedAt: null, reviewedByName: null, reviewedByIsAdmin: false,
  editedAt: null, editedByName: null, editedByIsAdmin: false,
}

function renderPanel() {
  return render(
    <AdminEditPanel userId="u1"
      id="m1"
      initial={{
        movement_type: 'on_educational_leave', detachment_id: 'd1', effective_date: '2026-10-01', expected_return: null,
        notes: null, reviewer_notes: null, review_status: 'pending', applied_to_status: false,
      }}
      detachments={[{ id: 'd1', name: 'Det 1' }]}
      guardMeta={{ full_name: 'G One', guard_code: 'G1', position: 'SG', status: 'on_duty' }}
      supervisorName="Sup"
      createdAt="2026-10-01T00:00:00Z"
      audit={audit}
    />,
  )
}
const save = async () => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Save Changes|Saving/ })) })
}
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms) })

beforeEach(() => {
  vi.useFakeTimers()
  stubPing()
  refresh.mockReset()
  mocks.updateMovementReport.mockReset().mockResolvedValue({ ok: true })
  mocks.dispatchMovementTransition.mockReset().mockResolvedValue({ ok: true })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('AdminEditPanel message timer', () => {
  it('a "Saved" flash followed by a persistent error: the error survives the old timer', async () => {
    renderPanel()
    await save()                                   // "Saved" at t = 0 (clear timer due at 3000)
    expect(screen.getByText('Saved')).toBeInTheDocument()
    mocks.updateMovementReport.mockResolvedValue({ ok: false, error: 'Field boom' })
    await advance(2000)
    await save()                                   // persistent error at t = 2000 (no clear timer of its own)
    expect(screen.getByText('Field boom')).toBeInTheDocument()
    await advance(1500)                            // t = 3500: the old "Saved" timer's deadline has passed
    expect(screen.getByText('Field boom')).toBeInTheDocument()
    await advance(10_000)
    expect(screen.getByText('Field boom')).toBeInTheDocument()
  })

  it('unmounting before the 3 s clear leaves no timer behind', async () => {
    const { unmount } = renderPanel()
    await save()
    expect(screen.getByText('Saved')).toBeInTheDocument()
    expect(vi.getTimerCount()).toBe(1)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
