import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const recordDeploymentSoundoff = vi.fn()
const refresh = vi.fn()

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/lib/deployment-soundoff/record', () => ({
  recordDeploymentSoundoff: (...a: unknown[]) => recordDeploymentSoundoff(...a),
}))
// Run the online path directly; the offline queue is out of scope here.
vi.mock('@/lib/offline/submit-with-offline-fallback', () => ({
  submitWithOfflineFallback: async (o: { online: () => Promise<void> }) => {
    await o.online()
    return { queued: false, blocked: false }
  },
}))
vi.mock('@/lib/offline/offline-save-error', () => ({ offlineSaveErrorMessage: () => 'offline error' }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({
  useSubmitTelemetry: () => () => ({ set: () => {}, flush: () => {} }),
}))
vi.mock('@/components/reports/LocationCapture', () => ({
  default: () => (
    <div>
      <input name="latitude" defaultValue="14.5" readOnly />
      <input name="longitude" defaultValue="121.0" readOnly />
    </div>
  ),
}))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))

import ConfirmArrivalForm from '@/app/dashboard/reports/guard/arrival/ConfirmArrivalForm'

function renderForm() {
  render(
    <ConfirmArrivalForm
      movementId="ao-1" detachmentName="Post A" shiftLabel="Day" effectiveDate="2026-09-30"
      deadlineIso="2026-09-30T00:00:00.000Z" userId="u1"
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Confirm Arrival' }))
}

describe('ConfirmArrivalForm', () => {
  let ping: ReturnType<typeof stubPing>
  beforeEach(() => { cleanup(); recordDeploymentSoundoff.mockReset(); refresh.mockReset(); ping = stubPing() })
  afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

  it('plain success shows the green "Arrival confirmed"', async () => {
    recordDeploymentSoundoff.mockResolvedValue({ ok: true, data: { id: 'a1' } })
    renderForm()
    await screen.findByText(/Arrival confirmed/)
    await waitFor(() => expect(refresh).toHaveBeenCalled())
  })

  it('online submit asks the action not to revalidate — its own router.refresh is the one render', async () => {
    recordDeploymentSoundoff.mockResolvedValue({ ok: true, data: { id: 'a1' } })
    renderForm()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(recordDeploymentSoundoff).toHaveBeenCalledWith(expect.objectContaining({ movementId: 'ao-1', revalidate: false }))
  })

  it('alreadyRecorded shows the blue notice, never "Arrival confirmed", and still refreshes', async () => {
    recordDeploymentSoundoff.mockResolvedValue({
      ok: true,
      data: { id: 'a1', alreadyRecorded: { soundedOffAt: '2026-09-29T23:42:00.000Z', recordedBy: 'supervisor' } },
    })
    renderForm()
    const box = await screen.findByRole('status')
    expect(box.textContent).toMatch(/Arrival already recorded/)
    expect(box.textContent).toContain('by a supervisor')
    expect(box.textContent).toContain('Nothing new was sent')
    expect(box.className).toContain('blue')
    expect(screen.queryByText(/Arrival confirmed/)).toBeNull()
    await waitFor(() => expect(refresh).toHaveBeenCalled())
  })

  it('a saved arrival with the server unreachable keeps the confirmation on screen: no refresh (a failed one would hard-reload the page)', async () => {
    ping.setReachable(false)
    recordDeploymentSoundoff.mockResolvedValue({ ok: true, data: { id: 'a1' } })
    renderForm()
    await screen.findByText(/Arrival confirmed/)
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(/Arrival confirmed/)).toBeTruthy()
  })
})
