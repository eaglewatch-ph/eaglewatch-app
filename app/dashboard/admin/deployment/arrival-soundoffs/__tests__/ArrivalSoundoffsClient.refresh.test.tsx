import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'

// The arrival actions do not revalidate for this page (record passes
// revalidate: false; bulk + void never revalidate), so each success path here
// must refresh itself or the list keeps showing the old state. The refresh goes through useSafeRefresh (h34): it
// probes /api/public/ping first and does nothing when the server is unreachable.

const refresh = vi.fn()
const voidDeploymentSoundoff = vi.fn()

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/deployment/arrival-soundoffs',
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('@/lib/deployment-soundoff/record', () => ({
  voidDeploymentSoundoff: (...a: unknown[]) => voidDeploymentSoundoff(...a),
}))
vi.mock('../AoPopup', () => ({ default: () => null }))
vi.mock('../ArrivalNewSoundoffsBanner', () => ({ ArrivalNewSoundoffsBanner: () => null }))
// Each modal stub exposes its success callback as a button.
vi.mock('@/components/arrival-soundoff/RecordArrivalModal', () => ({
  default: ({ onRecorded }: { onRecorded: () => void }) => <button onClick={onRecorded}>stub: recorded</button>,
}))
vi.mock('@/components/arrival-soundoff/BulkRecordArrivalModal', () => ({
  default: ({ onDone }: { onDone: (r: unknown) => void }) => (
    <button onClick={() => onDone({ recorded: 1, alreadyRecorded: 0, failed: 1 })}>stub: bulk recorded</button>
  ),
}))
vi.mock('@/components/arrival-soundoff/BulkVoidArrivalModal', () => ({
  default: ({ onDone }: { onDone: (r: unknown) => void }) => (
    <button onClick={() => onDone({ voided: 1, failed: 1 })}>stub: bulk voided</button>
  ),
}))

import { toast } from '@/__tests__/helpers/sonner-mock'
import ArrivalSoundoffsClient, { type ClientRow } from '../ArrivalSoundoffsClient'

const ROW: ClientRow = {
  movementId: 'ao-1', guardId: 'g1', guardName: 'Juan Cruz', guardCode: 'G-1',
  detachmentId: 'd1', detachmentName: 'Post A', shiftLabel: 'Day',
  effectiveDateLabel: 'Oct 1, 2026', windowLabel: '7:00 → 9:00 AM',
  isConfirmed: true, recordedByLabel: 'Sup · Supervisor', recordedAtLabel: '7:42 AM',
  explicitSoundoffId: 's1', latitude: null, longitude: null, photoUrl: null, photoLost: false,
  statusPill: <span>Confirmed</span>,
}

// Still waiting: no arrival recorded, so Record arrival applies and there is nothing to remove.
const WAITING_ROW: ClientRow = {
  ...ROW, movementId: 'ao-2', guardId: 'g2', guardName: 'Ana Reyes', guardCode: 'G-2',
  isConfirmed: false, explicitSoundoffId: null, recordedByLabel: null, recordedAtLabel: null,
}

function renderClient(canEdit = true, rows: ClientRow[] = [ROW]) {
  render(<ArrivalSoundoffsClient rows={rows} renderedAt={0} pickedDetachmentId={null} canEdit={canEdit} />)
}

// Remove arrival record lives in the row's "Action ···" menu. Every row renders a phone card (first menu) and a table row (second).
async function removeFromMenu() {
  await userEvent.setup().click(screen.getAllByRole('button', { name: /^Action ··· for Juan Cruz/ })[0])
  await userEvent.setup().click(await screen.findByRole('menuitem', { name: 'Remove arrival record' }))
}

describe('ArrivalSoundoffsClient refreshes after every arrival write', () => {
  let ping: ReturnType<typeof stubPing>
  beforeEach(() => { cleanup(); refresh.mockReset(); voidDeploymentSoundoff.mockReset(); ping = stubPing() })
  afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

  it('single record (RecordArrivalModal onRecorded)', async () => {
    renderClient()
    fireEvent.click(screen.getByRole('button', { name: 'stub: recorded' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(ping.pings()).toBe(1)
  })

  it('single record with the server unreachable: no router.refresh, the offline toast path runs', async () => {
    ping.setReachable(false)
    renderClient()
    fireEvent.click(screen.getByRole('button', { name: 'stub: recorded' }))
    await waitFor(() => expect(ping.pings()).toBe(1))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('bulk record, including a partial success (BulkRecordArrivalModal onDone)', async () => {
    renderClient()
    fireEvent.click(screen.getByRole('button', { name: 'stub: bulk recorded' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('bulk void, including a partial success (BulkVoidArrivalModal onDone)', async () => {
    renderClient()
    fireEvent.click(screen.getByRole('button', { name: 'stub: bulk voided' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('row Remove arrival record → confirm', async () => {
    voidDeploymentSoundoff.mockResolvedValue({ ok: true, data: { id: 's1' } })
    renderClient()
    await removeFromMenu()
    await dialog()
    fireEvent.change(screen.getByPlaceholderText(/recorded against wrong guard/), { target: { value: 'wrong guard' } })
    fireEvent.click(await dialogBtn('Remove arrival record'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(voidDeploymentSoundoff).toHaveBeenCalledWith({ id: 's1', reason: 'wrong guard' })
  })

  it('a refused removal does not refresh', async () => {
    voidDeploymentSoundoff.mockResolvedValue({ error: 'You are not authorized to void this record.' })
    renderClient()
    await removeFromMenu()
    await dialog()
    fireEvent.change(screen.getByPlaceholderText(/recorded against wrong guard/), { target: { value: 'wrong guard' } })
    fireEvent.click(await dialogBtn('Remove arrival record'))
    await screen.findByText('You are not authorized to void this record.')
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})

// #3064. Failure caught: a view-only admin (the record / remove actions refuse them) was still shown Record arrival, Remove arrival record
// and the bulk selection, buttons that can only end in a refusal. View assignment order stays: it is read-only.
describe('ArrivalSoundoffsClient for an admin who cannot edit Deployment', () => {
  afterEach(() => cleanup())

  it('shows Record arrival, Remove arrival record and row selection to an editor', async () => {
    renderClient(true, [ROW, WAITING_ROW])
    expect(screen.getAllByRole('button', { name: /^Record arrival for Ana Reyes/ }).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('checkbox').length).toBeGreaterThan(0)
    await userEvent.setup().click(screen.getAllByRole('button', { name: /^Action ··· for Juan Cruz/ })[0])
    expect(await screen.findByRole('menuitem', { name: 'Remove arrival record' })).toBeTruthy()
  })

  it('hides Record arrival, Remove arrival record and the selection checkboxes (so no bulk bar) but keeps View assignment order', () => {
    renderClient(false, [ROW, WAITING_ROW])
    expect(screen.queryByRole('button', { name: /^Record arrival/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Action ···/ })).toBeNull()
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    expect(screen.getAllByRole('button', { name: /^View assignment order for Juan Cruz/ }).length).toBeGreaterThan(0)
  })
})

// Failure caught: a row confirmed only by a DAR time-in has no explicit record, and the restyle took away the editor's way to record
// the earlier call time (it must stay reachable from the row's Action menu).
describe('ArrivalSoundoffsClient record arrival on an auto-confirmed row', () => {
  afterEach(() => cleanup())

  it('offers Record arrival in the menu for an editor, and not for a view-only admin', async () => {
    const autoConfirmed: ClientRow = { ...ROW, explicitSoundoffId: null, recordedByLabel: null, recordedAtLabel: null }
    renderClient(true, [autoConfirmed])
    await userEvent.setup().click(screen.getAllByRole('button', { name: /^Action ··· for Juan Cruz/ })[0])
    expect(await screen.findByRole('menuitem', { name: 'Record arrival' })).toBeTruthy()
    cleanup()
    renderClient(false, [autoConfirmed])
    expect(screen.queryByRole('button', { name: /^Action ···/ })).toBeNull()
  })
})

// Failure caught: ticks left over from another page kept counting in the bar ("2 selected") while the action only acted on the
// rows now on screen.
describe('ArrivalSoundoffsClient selection follows the visible rows', () => {
  afterEach(() => cleanup())

  it('drops ticks for rows that are no longer shown', async () => {
    const { rerender } = render(<ArrivalSoundoffsClient rows={[WAITING_ROW]} renderedAt={0} pickedDetachmentId={null} canEdit />)
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Ana Reyes' })[0])
    expect(await screen.findByText('1 selected')).toBeTruthy()
    rerender(<ArrivalSoundoffsClient rows={[ROW]} renderedAt={0} pickedDetachmentId={null} canEdit />)
    await waitFor(() => expect(screen.queryByText('1 selected')).toBeNull())
  })

  // Failure caught: a ticked waiting guard that a DAR time-in confirms (still in rows, no longer selectable) or that someone else
  // records (record becomes remove) stayed ticked, so the bar counted a row the bulk action no longer acts on, or under the wrong action.
  it('drops a tick when the same row stops being recordable, or switches from record to remove', async () => {
    const { rerender } = render(<ArrivalSoundoffsClient rows={[WAITING_ROW]} renderedAt={0} pickedDetachmentId={null} canEdit />)
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Ana Reyes' })[0])
    expect(await screen.findByText('1 selected')).toBeTruthy()
    const autoConfirmed: ClientRow = { ...WAITING_ROW, isConfirmed: true }
    rerender(<ArrivalSoundoffsClient rows={[autoConfirmed]} renderedAt={0} pickedDetachmentId={null} canEdit />)
    await waitFor(() => expect(screen.queryByText('1 selected')).toBeNull())
    expect(screen.queryByText(/Remove arrival record \(/)).toBeNull()

    cleanup()
    const second = render(<ArrivalSoundoffsClient rows={[WAITING_ROW]} renderedAt={0} pickedDetachmentId={null} canEdit />)
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Ana Reyes' })[0])
    expect(await screen.findByText('1 selected')).toBeTruthy()
    second.rerender(<ArrivalSoundoffsClient rows={[{ ...WAITING_ROW, isConfirmed: true, explicitSoundoffId: 's2' }]} renderedAt={0} pickedDetachmentId={null} canEdit />)
    await waitFor(() => expect(screen.queryByText('1 selected')).toBeNull())
    expect(screen.queryByText(/Remove arrival record \(/)).toBeNull()
  })
})
