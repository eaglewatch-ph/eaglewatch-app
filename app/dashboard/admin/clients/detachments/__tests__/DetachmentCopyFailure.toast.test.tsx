import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest'
import { render, screen, cleanup, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

vi.mock('../actions', () => ({ deleteDetachment: vi.fn(), updateDetachmentStatus: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
// The drawer's data loaders hit the server; never resolving keeps it on its skeleton, which
// is irrelevant to the Copy button under test.
vi.mock('../command-drawer-data', () => ({
  getDetachmentCommandData: () => new Promise(() => {}),
  getDetachmentExperienceTrend: () => new Promise(() => {}),
}))
vi.mock('../geocode-actions', () => ({ runSingleGeocode: vi.fn() }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => null }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-07' }))

import DetachmentRowActions from '../DetachmentRowActions'
import DetachmentCommandDrawer from '../DetachmentCommandDrawer'

const clipboard = {
  name: 'Alpha Mall', contact_number: null, address_1: null, address_2: null,
  city: 'Makati', uniform_type: null, duty_ds_start: null,
}
const COPY_FAILED = 'Copy failed — your browser may not allow clipboard access'

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.hasPointerCapture) (Element.prototype as any).hasPointerCapture = () => false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.scrollIntoView) (Element.prototype as any).scrollIntoView = () => {}
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks() })

describe('detachment copy failure — a toast, never alert()', () => {
  it('row actions: a failed clipboard write toasts and never alerts or flashes "Copied!"', async () => {
    const alertSpy = vi.fn(); window.alert = alertSpy
    const user = userEvent.setup()
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied')) // after setup(): it installs its own stub
    render(
      <DetachmentRowActions
        detachment={{ ...clipboard, id: 'd1', detachment_id: null, status: 'operational', email: null, area: null, start_date: null, end_date: null }}
        clientName="Client" dcName={null} dcContact={null} rosterClusterIds={['d1']} canEdit canRoster
      />,
    )
    await user.click(screen.getAllByRole('button', { name: / actions$/, hidden: true })[0])
    await user.click(await screen.findByRole('menuitem', { name: /copy detachment details/i }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(COPY_FAILED))
    expect(alertSpy).not.toHaveBeenCalled()
    expect(screen.queryByText('Copied!')).toBeNull()
  })

  it('command drawer: a failed clipboard write toasts and never alerts or flashes "Copied"', async () => {
    const alertSpy = vi.fn(); window.alert = alertSpy
    const user = userEvent.setup()
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'))
    render(
      <DetachmentCommandDrawer
        open onOpenChange={() => {}} id="d1" name="Alpha Mall" status="operational" detachmentId={null}
        clipboard={clipboard} dcName={null} dcContact={null} area={null} city="Makati"
        rosterClusterIds={['d1']} canEdit canRoster
      />,
    )
    await user.click(await screen.findByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(COPY_FAILED))
    expect(alertSpy).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull()
  })
})
