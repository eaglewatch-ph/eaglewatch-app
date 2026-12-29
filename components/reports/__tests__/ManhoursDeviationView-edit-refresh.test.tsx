import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

// Rule S, one refresh per click: EditShiftTimesModal saves, then router.refresh()es ITSELF and closes. The view that
// hosts it must not add a refresh of its own through onSaved (that made every successful save repaint twice).
// This mounts the REAL view with the REAL modal and counts router.refresh across one save.
const { saveDutyShift, refresh } = vi.hoisted(() => ({ saveDutyShift: vi.fn(), refresh: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('@/components/PeriodFilterChips', () => ({ default: () => null }))
vi.mock('@/app/dashboard/admin/master-lists/stores/BulkResolveDrift', () => ({ ResolveDriftRowButton: () => null }))
vi.mock('@/app/dashboard/admin/master-lists/stores/duty-actions', () => ({ saveDutyShift }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import ManhoursDeviationView, { type DetDevBlock } from '../ManhoursDeviationView'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const BLOCK: DetDevBlock = {
  id: 'det-1', name: 'Store A', dsAuthHrs: 24, dsActualHrs: 24, nsAuthHrs: 0, nsActualHrs: 0,
  dutyDsStart: '08:00:00', dutyDsEnd: '20:00:00', dutyNsStart: null, dutyNsEnd: null,
}

function renderView() {
  render(
    <ManhoursDeviationView
      blocks={[BLOCK]} periods={[]} periodStart="2026-10-01" periodEnd="2026-10-15" detFilter="" shiftFilter="DS"
      allDetachments={[{ id: 'det-1', name: 'Store A' }]} isAdmin viewerIsAdmin userId="u1" today="2026-10-07" countedThrough="2026-10-06" shiftsStillOpen={0}
    />,
  )
}
async function openAndSave() {
  fireEvent.click((await screen.findAllByTitle('Click to edit duty time'))[0])
  fireEvent.change(await screen.findByDisplayValue('20:00'), { target: { value: '19:00' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
}

beforeEach(() => { stubPing(); vi.clearAllMocks() })

describe('ManhoursDeviationView → EditShiftTimesModal save', () => {
  it('a successful save repaints exactly once', async () => {
    saveDutyShift.mockResolvedValue({ ok: true })
    renderView()
    await openAndSave()
    await waitFor(() => expect(saveDutyShift).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByDisplayValue('19:00')).toBeNull())   // the modal closed
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
  it('a rejected save repaints exactly once and keeps the modal open', async () => {
    saveDutyShift.mockRejectedValue(new Error('redacted'))
    renderView()
    await openAndSave()
    await screen.findByText('Save failed — check your connection and try again.')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })
