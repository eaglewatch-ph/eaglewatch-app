import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('../actions', () => ({ deleteDetachment: vi.fn(), updateDetachmentStatus: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
// The drawer's data loaders hit the server; never resolving keeps it on its skeleton, which is irrelevant here.
vi.mock('../command-drawer-data', () => ({
  getDetachmentCommandData: () => new Promise(() => {}),
  getDetachmentExperienceTrend: () => new Promise(() => {}),
}))
vi.mock('../geocode-actions', () => ({ runSingleGeocode: vi.fn() }))
const open = vi.fn()
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open }) }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-07' }))

import DetachmentCommandDrawer from '../DetachmentCommandDrawer'

const clipboard = {
  name: 'Alpha Mall', contact_number: null, address_1: null, address_2: null,
  city: 'Makati', uniform_type: null, duty_ds_start: null,
}

function renderDrawer(extra: { canRoster?: boolean; canFileMovement?: boolean }) {
  render(
    <DetachmentCommandDrawer
      open onOpenChange={() => {}} id="d1" name="Alpha Mall" status="operational" detachmentId={null}
      clipboard={clipboard} dcName={null} dcContact={null} area={null} city="Makati"
      rosterClusterIds={['d1']} canEdit canRoster={extra.canRoster ?? true} canFileMovement={extra.canFileMovement}
    />,
  )
}

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.hasPointerCapture) (Element.prototype as any).hasPointerCapture = () => false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.scrollIntoView) (Element.prototype as any).scrollIntoView = () => {}
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('detachment command drawer — movement access (Deployment edit)', () => {
  it('an editor gets File movement and an unlocked File request', async () => {
    const user = userEvent.setup()
    renderDrawer({ canFileMovement: true })
    await user.click(await screen.findByRole('button', { name: /File movement/ }))
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'movement' })
    await user.click(screen.getByRole('button', { name: /File request/ }))
    expect(open.mock.calls[1][0]).toMatchObject({ kind: 'request', lockKind: false })
  })

  it('a Deployment viewer gets no File movement and File request opens locked to requests', async () => {
    const user = userEvent.setup()
    renderDrawer({ canFileMovement: false })
    await user.click(await screen.findByRole('button', { name: /File request/ }))
    expect(screen.queryByRole('button', { name: /File movement/ })).toBeNull()
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'request', lockKind: true })
  })

  it('defaults to the safe viewer behaviour when the flag is omitted', async () => {
    renderDrawer({})
    expect(await screen.findByRole('button', { name: /File request/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /File movement/ })).toBeNull()
  })

  it('a clients-only admin (no Deployment view) is offered neither', async () => {
    renderDrawer({ canRoster: false, canFileMovement: false })
    await screen.findByRole('button', { name: 'Copy' })
    expect(screen.queryByRole('button', { name: /File (movement|request)/ })).toBeNull()
  })
})
