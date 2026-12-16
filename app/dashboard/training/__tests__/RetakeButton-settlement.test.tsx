import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, configure, cleanup, within } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { SAFE_REFRESH_TOAST_ID, OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import type { GuardPortalHome, GuardModuleView, GuardCurriculumBlock } from '@/types/training'

// Full-suite load can starve a 1s default wait; the awaited states are deterministic.
configure({ asyncUtilTimeout: 5000 })

// Rule S for RetakeButton.onRetake (a W action: retakeModule reopens a module in several
// steps, so a returned failure may follow a partial write). success → refresh ×1; returned
// failure → the server error toast AND refresh ×1; a REJECTED call → breadcrumb + the matrix
// message (never the raw error) + refresh ×1. A retake never navigates.
const h = vi.hoisted(() => ({
  refresh: vi.fn(), push: vi.fn(), breadcrumb: vi.fn(), toastError: vi.fn(), retakeModule: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: h.push }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: h.breadcrumb }))
vi.mock('sonner', () => ({ toast: { error: h.toastError, success: vi.fn(), dismiss: vi.fn() } }))
vi.mock('../actions', () => ({ retakeModule: h.retakeModule }))

import { PortalHome } from '../PortalHome'

const RAW = 'network-drop-xyz'
const MSG = 'Retake failed — check your connection and try again. The module may already be reopened.'

const module_: GuardModuleView = {
  id: 'mod-1', curriculum_id: 'curr-1', title: 'Fire Safety', description: null,
  position: 1, is_required: true, status: 'published',
  refresher_interval_value: 6, refresher_interval_unit: 'months',
  refresher_scope: 'full', content_language: 'en', notebooklm_url: null,
  version: 1, created_at: '2026-01-01T00:00:00Z', created_by: null, updated_at: '2026-01-01T00:00:00Z',
  lessons: [], hasExam: false, examPassPct: null, examId: null,
  progress: { moduleId: 'mod-1', state: 'complete', stepsDone: 3, stepsTotal: 3 },
  resumeLessonId: null, completedAt: '2026-03-01T00:00:00Z', cycle: 1,
  dueAt: null, recertState: 'up_to_date', cadenceSource: 'module',
}
const block: GuardCurriculumBlock = {
  curriculumId: 'curr-1', name: 'Core Track', description: null,
  overallPct: 100, requiredComplete: true, modules: [module_],
}
const home: GuardPortalHome = {
  identity: {
    employeeId: 'emp-1', fullName: 'Juan Dela Cruz', guardCode: 'EW-1234', position: 'Guard',
    status: 'on_duty', detachmentName: 'Ayala North', startDate: '2024-03-15', supervisorName: 'Maria Santos',
  },
  employmentHistory: { employments: [], totalDays: null, allDated: false, hasPrior: false },
  curricula: [block], overallPct: 100, requiredComplete: true,
  continueLessonId: null, continueExamModuleId: null, preview: false, isAdmin: false,
}

// No previewAs → the Retake button renders. Open the confirm dialog, then confirm.
const open = async (h0: GuardPortalHome = home) => {
  render(<PortalHome home={h0} today="2026-09-10" nowMs={Date.parse('2026-09-10T04:00:00Z')} />)
  fireEvent.click(screen.getByRole('button', { name: /Retake/ }))
  await dialog()
}
const retake = async () => {
  await open()
  fireEvent.click(await dialogBtn('Retake'))
}
const called = () => waitFor(() => expect(h.retakeModule).toHaveBeenCalledWith('mod-1'))
// The dialog closes once the transition settles → the plain Retake button is back.
const settled = () => waitFor(() => expect(screen.getByRole('button', { name: /Retake/ })).toBeEnabled())

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.clearAllMocks()
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

// Retake restarts a finished module (lessons and exam), so it asks first: without the dialog a stray tap on the
// 12 px row starts it over with no way back.
describe('RetakeButton confirm dialog', () => {
  it('opens a dialog naming the module; Cancel never calls retakeModule', async () => {
    await open()
    expect(within(await dialog()).getByText(/“Fire Safety” start again/)).toBeTruthy()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(h.retakeModule).not.toHaveBeenCalled()
  })

  it('an exam-only refresher says only the exam starts again (the lessons are kept)', async () => {
    const examOnly: GuardModuleView = { ...module_, refresher_scope: 'exam_only', hasExam: true }
    await open({ ...home, curricula: [{ ...block, modules: [examOnly] }] })
    const text = (await dialog()).textContent ?? ''
    expect(text).toMatch(/Your exam for “Fire Safety” starts again/)
    expect(text).toMatch(/lessons stay done/)
    expect(text).not.toMatch(/lessons and exam/)
  })

  it('"Retake" in the dialog calls retakeModule once', async () => {
    h.retakeModule.mockResolvedValue({ ok: true })
    await retake(); await called(); await settled()
    expect(h.retakeModule).toHaveBeenCalledTimes(1)
  })
})

describe('RetakeButton.onRetake', () => {
  it('ok → refresh ×1, no error', async () => {
    h.retakeModule.mockResolvedValue({ ok: true })
    await retake(); await called(); await settled()
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.toastError).not.toHaveBeenCalled()
    expect(h.push).not.toHaveBeenCalled()
  })

  it('returned failure → server error shown, refresh ×1 (reopen is multi-step)', async () => {
    h.retakeModule.mockResolvedValue({ ok: false, error: 'Too many retakes' })
    await retake(); await called(); await settled()
    expect(h.toastError).toHaveBeenCalledWith('Too many retakes')
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.push).not.toHaveBeenCalled()
  })

  it('rejects → message, breadcrumb, refresh ×1', async () => {
    h.retakeModule.mockRejectedValue(new Error(RAW))
    await retake(); await called(); await settled()
    expect(h.toastError).toHaveBeenCalledWith(MSG)
    for (const call of h.toastError.mock.calls) expect(String(call[0])).not.toContain(RAW)
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'training:retake')
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.push).not.toHaveBeenCalled()
  })
})

// The recovery refresh goes through useSafeRefresh: with the server unreachable a rejected retake must not refresh (Next 16.4.3
// would hard-reload the page); it shows the connection toast and keeps the failure text.
describe('RetakeButton.onRetake with the server unreachable', () => {
  it('rejects → no refresh, the connection toast is shown, the failure toast was shown', async () => {
    ping.setReachable(false)
    h.retakeModule.mockRejectedValue(new Error(RAW))
    await retake(); await called(); await settled()
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(h.toastError).toHaveBeenCalledWith(MSG)
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('a returned failure repaints through the probe too (the reopen may have partly written)', async () => {
    ping.setReachable(false)
    h.retakeModule.mockResolvedValue({ ok: false, error: 'Too many retakes' })
    await retake(); await called(); await settled()
    await settleProbes()
    expect(h.toastError).toHaveBeenCalledWith('Too many retakes')
    expect(ping.pings()).toBeGreaterThan(0)
  })
})
