import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import type { InspectionRoundWindow } from '@/lib/post-inspections/types'

// replaceRoundWindows no longer revalidatePath; each ShiftWindows Save is the one repaint.
// The windows are replaced by one atomic RPC, so a returned { error } wrote nothing (x0);
// a rejection may follow a committed replace (x1) and keeps the rows dirty so Save stays
// available. Success x1.
const { replace, refresh, breadcrumb, toastError, toastSuccess } = vi.hoisted(() => ({
  replace: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('sonner', () => ({ toast: { error: toastError, success: toastSuccess, dismiss: vi.fn() } }))
vi.mock('../../actions', () => ({ replaceRoundWindows: replace }))

import RoundWindowsEditor from '../RoundWindowsEditor'

const MSG = 'Save failed — check your connection and try again. It may already be saved.'
const WINDOWS: InspectionRoundWindow[] = [
  { id: 'w1', detachment_id: 'det-1', shift: 'DS', round_no: 1, start_time: '08:00:00', end_time: '10:00:00' },
  { id: 'w2', detachment_id: 'det-1', shift: 'NS', round_no: 1, start_time: '20:00:00', end_time: '22:00:00' },
]

function renderEditor() {
  render(<RoundWindowsEditor detachmentId="det-1" roundWindows={WINDOWS} rev={7} canEdit />)
}
// Edit the DS round-1 end time, then press "Save DS windows".
async function saveDs() {
  const inputs = document.querySelectorAll('input[type="time"]')
  fireEvent.change(inputs[1], { target: { value: '11:00' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save DS windows' }))
  await waitFor(() => expect(replace).toHaveBeenCalledTimes(1))
  expect(replace).toHaveBeenCalledWith('det-1', 'DS', [{ round_no: 1, start_time: '08:00', end_time: '11:00' }], 7)
}
const settled = () => waitFor(() => expect(document.querySelectorAll('input[type="time"]')[0]).toBeEnabled())

beforeEach(() => { vi.clearAllMocks() })

// The recovery refresh probes /api/public/ping first (useSafeRefresh): the server answers unless a test flips it.
let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('RoundWindowsEditor — one render per click', () => {
  it('success: saved toast + refresh x1, Save returns to disabled (clean)', async () => {
    replace.mockResolvedValue({ ok: true })
    renderEditor()
    await saveDs()
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('DS windows saved'))
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Save DS windows' })).toBeDisabled()
  })

  it('returned { error } (atomic RPC, nothing written): error toast, refresh x0, still dirty', async () => {
    replace.mockResolvedValue({ error: 'Round 1 appears twice.' })
    renderEditor()
    await saveDs()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Round 1 appears twice.'))
    await settled()
    expect(refresh).not.toHaveBeenCalled()
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Save DS windows' })).toBeEnabled()
  })

  it('returned { error, uncertain } (the replace may have landed, response lost): server text, refresh x1, no breadcrumb, rows stay dirty so Save stays available', async () => {
    replace.mockResolvedValue({ error: MSG, uncertain: true })
    renderEditor()
    await saveDs()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(MSG))
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Save DS windows' })).toBeEnabled()
    // The admin's edit is still in the input (the draft is dirty, not reset to the server rows): a retry sends it again.
    expect((document.querySelectorAll('input[type="time"]')[1] as HTMLInputElement).value).toBe('11:00')
  })

  it('rejects with a NEXT_REDIRECT (expired session): navigating away — no toast, no breadcrumb, no refresh', async () => {
    replace.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    renderEditor()
    await saveDs()
    await settled()
    expect(toastError).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(toastSuccess).not.toHaveBeenCalled()
  })

  it('rejects: PR B message (no raw text), breadcrumb, refresh x1, Save still available', async () => {
    replace.mockRejectedValue(new Error('socket hang up'))
    renderEditor()
    await saveDs()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(MSG))
    expect(JSON.stringify(toastError.mock.calls)).not.toContain('socket hang up')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'post-inspections:round-windows')
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Save DS windows' })).toBeEnabled()
  })

  it('rejects: the time inputs stay locked until the recovery probe settles, then re-enable (the refresh runs inside the transition)', async () => {
    let release: () => void = () => {}
    ping.fetch.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ ok: true, status: 204 } as Response) }))
    replace.mockRejectedValue(new Error('socket hang up'))
    renderEditor()
    await saveDs()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(MSG))
    await waitFor(() => expect(ping.fetch).toHaveBeenCalledTimes(1))
    await settleProbes()
    // The probe is unresolved: the refresh has not landed, so an edit typed now would be overwritten by the reseed. Still locked.
    expect(refresh).not.toHaveBeenCalled()
    expect(document.querySelectorAll('input[type="time"]')[0]).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save DS windows' })).toBeDisabled()
    release()
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Save DS windows' })).toBeEnabled()
  })

  it('server unreachable (rejects, ping fails): no refresh, connection toast shown, the fixed text stays', async () => {
    ping.setReachable(false)
    replace.mockRejectedValue(new Error('socket hang up'))
    renderEditor()
    await saveDs()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(MSG))
    expect(JSON.stringify(toastError.mock.calls)).not.toContain('socket hang up')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'post-inspections:round-windows')
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything())
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Save DS windows' })).toBeEnabled()
  })
})

// ShiftWindows seeds its rows from `initial` once, and the replace has no concurrency token: without
// a re-seed, a save after another admin's edit silently overwrites it. The rows follow the server.
describe('RoundWindowsEditor — rows follow the server', () => {
  const timeInputs = () => [...document.querySelectorAll('input[type="time"]')] as HTMLInputElement[]

  it('rerender with new windows: the rows show them', () => {
    const { rerender } = render(<RoundWindowsEditor detachmentId="det-1" roundWindows={WINDOWS} rev={7} canEdit />)
    expect(timeInputs().map((i) => i.value)).toEqual(['08:00', '10:00', '20:00', '22:00'])
    rerender(<RoundWindowsEditor detachmentId="det-1" rev={7} canEdit roundWindows={[
      { ...WINDOWS[0], start_time: '07:00:00', end_time: '09:30:00' },
      { id: 'w3', detachment_id: 'det-1', shift: 'DS', round_no: 2, start_time: '12:00:00', end_time: '14:00:00' },
      WINDOWS[1],
    ]} />)
    expect(timeInputs().map((i) => i.value)).toEqual(['07:00', '09:30', '12:00', '14:00', '20:00', '22:00'])
    // follows the server, so nothing is dirty
    expect(screen.getByRole('button', { name: 'Save DS windows' })).toBeDisabled()
  })

  it('rerender with identical windows keeps an unsaved edit', () => {
    const { rerender } = render(<RoundWindowsEditor detachmentId="det-1" roundWindows={WINDOWS} rev={7} canEdit />)
    fireEvent.change(timeInputs()[1], { target: { value: '11:00' } })
    rerender(<RoundWindowsEditor detachmentId="det-1" roundWindows={WINDOWS.map((w) => ({ ...w }))} rev={7} canEdit />)
    expect(timeInputs()[1].value).toBe('11:00')
    expect(screen.getByRole('button', { name: 'Save DS windows' })).toBeEnabled()
  })
})

// The per-shift remount is gone (per-field reconciliation): a refresh that changes one shift's windows
// reconciles it in place, keeping the keyboard focus and an unsaved edit.
describe('RoundWindowsEditor — a refresh reconciles in place', () => {
  const timeInputs = () => [...document.querySelectorAll('input[type="time"]')] as HTMLInputElement[]
  const ui = (windows: InspectionRoundWindow[], rev = 7) => <RoundWindowsEditor detachmentId="det-1" roundWindows={windows} rev={rev} canEdit />
  const OTHER_DS: InspectionRoundWindow[] = [{ ...WINDOWS[0], start_time: '07:00:00', end_time: '09:30:00' }, WINDOWS[1]]

  it('keyboard focus stays on an untouched input while another admin\'s windows arrive', () => {
    const { rerender } = render(ui(WINDOWS))
    timeInputs()[0].focus()
    expect(document.activeElement).toBe(timeInputs()[0])
    rerender(ui(OTHER_DS))
    expect(timeInputs()[0].value).toBe('07:00')       // followed the server
    expect(document.activeElement).toBe(timeInputs()[0])
  })

  it('an unsaved edit in a shift survives a refresh that changes the OTHER shift', () => {
    const { rerender } = render(ui(WINDOWS))
    fireEvent.change(timeInputs()[1], { target: { value: '11:00' } })       // DS dirty
    rerender(ui([WINDOWS[0], { ...WINDOWS[1], start_time: '19:00:00' }]))   // NS changed
    expect(timeInputs().map((i) => i.value)).toEqual(['08:00', '11:00', '19:00', '22:00'])
  })

  it('an unsaved edit in a shift survives a refresh that changes the SAME shift (dirty draft kept)', () => {
    const { rerender } = render(ui(WINDOWS))
    fireEvent.change(timeInputs()[1], { target: { value: '11:00' } })
    rerender(ui(OTHER_DS))
    expect(timeInputs()[0].value).toBe('08:00')
    expect(timeInputs()[1].value).toBe('11:00')
    expect(screen.getByRole('button', { name: 'Save DS windows' })).toBeEnabled()
  })

  it('a successful save then its refresh: rows show the saved windows, focus kept, Save disabled', async () => {
    replace.mockResolvedValue({ ok: true })
    const { rerender } = render(ui(WINDOWS))
    await saveDs()
    await settled()
    timeInputs()[1].focus()
    rerender(ui([{ ...WINDOWS[0], end_time: '11:00:00' }, WINDOWS[1]]))
    expect(timeInputs()[1].value).toBe('11:00')
    expect(document.activeElement).toBe(timeInputs()[1])
    expect(screen.getByRole('button', { name: 'Save DS windows' })).toBeDisabled()
  })
})

// The replace carries the round_windows_rev it loaded. A stale save is a typed { error, stale: true }
// (mapped by SQLSTATE in the action): toast, one refresh, then the refreshed windows replace the draft.
// The rev alone cannot see an overwrite once an unrelated refresh has advanced it under a dirty draft, so
// each shift also remembers the server rows its draft started from and refuses a save built on older ones.
describe('RoundWindowsEditor — concurrency token', () => {
  const STALE = 'Another admin edited these round windows. Your view has been refreshed — check and save again.'
  const dsInputs = () => [...document.querySelectorAll('input[type="time"]')].slice(0, 2) as HTMLInputElement[]
  const nsInput = () => document.querySelectorAll('input[type="time"]')[2] as HTMLInputElement
  const editDs = (v: string) => fireEvent.change(dsInputs()[1], { target: { value: v } })
  const editNs = (v: string) => fireEvent.change(nsInput(), { target: { value: v } })
  const saveDsOn = saveDs
  const THEIRS = WINDOWS.map((w) => (w.shift === 'DS' && w.round_no === 1 ? { ...w, start_time: '06:00:00' } : w))
  const ui = (windows: InspectionRoundWindow[], rev: number) => (
    <RoundWindowsEditor detachmentId="det-1" roundWindows={windows} rev={rev} canEdit />
  )

  it('stale → toast, refresh x1, then the refreshed windows replace the draft and Save is off', async () => {
    replace.mockResolvedValue({ error: STALE, stale: true })
    const { rerender } = render(ui(WINDOWS, 7))
    await saveDsOn()
    await settled()
    expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/Another admin edited/))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    rerender(ui(THEIRS, 8))
    expect(dsInputs()[0].value).toBe('06:00')       // their value
    expect(dsInputs()[1].value).toBe('10:00')       // not our 11:00 draft
    expect(screen.getByRole('button', { name: 'Save DS windows' })).toBeDisabled()
  })

  it('a returned non-stale error keeps the draft and does not repaint', async () => {
    replace.mockResolvedValue({ error: 'Round 1 appears twice.' })
    render(ui(WINDOWS, 7))
    await saveDs()
    await settled()
    expect(refresh).not.toHaveBeenCalled()
    expect(dsInputs()[1].value).toBe('11:00')
    expect(screen.getByRole('button', { name: 'Save DS windows' })).toBeEnabled()
  })

  it('a successful save by THIS admin (rev 7 → 8) does not wipe the other shift\'s unsaved edit', async () => {
    replace.mockResolvedValue({ ok: true })
    const { rerender } = render(ui(WINDOWS, 7))
    editNs('21:00')    // dirty NS, unsaved
    await saveDsOn()
    await settled()
    rerender(ui(WINDOWS, 8))
    expect(nsInput().value).toBe('21:00')
  })

  it('dirty DS draft + another admin\'s DS change arrives by an unrelated refresh → Save refuses locally, shows theirs, no RPC', async () => {
    const { rerender } = render(ui(WINDOWS, 7))
    editDs('09:00')                                  // dirty, based on rev 7's DS rows
    rerender(ui(THEIRS, 8))                          // our draft survives the refresh
    expect(dsInputs()[1].value).toBe('09:00')
    fireEvent.click(screen.getByRole('button', { name: 'Save DS windows' }))
    await settled()
    expect(replace).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/Another admin edited/))
    expect(dsInputs()[0].value).toBe('06:00')
    expect(dsInputs()[1].value).toBe('10:00')
    expect(screen.getByRole('button', { name: 'Save DS windows' })).toBeDisabled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('dirty NS draft survives an unrelated DS change and still saves (with the new rev)', async () => {
    replace.mockResolvedValue({ ok: true })
    const { rerender } = render(ui(WINDOWS, 7))
    editNs('21:00')
    rerender(ui(THEIRS, 8))
    fireEvent.click(screen.getByRole('button', { name: 'Save NS windows' }))
    await waitFor(() => expect(replace).toHaveBeenCalledWith('det-1', 'NS', expect.anything(), 8))
  })
})

// An uncertain / rejected save that DID land leaves the rows dirty; the refresh then brings those very rows down and
// moves the server key under the draft. That must read as "already saved", not as another admin's edit.
describe('RoundWindowsEditor — a save that landed after an uncertain / rejected response', () => {
  const timeInputs = () => [...document.querySelectorAll('input[type="time"]')] as HTMLInputElement[]
  const ui = (windows: InspectionRoundWindow[], rev: number) => <RoundWindowsEditor detachmentId="det-1" roundWindows={windows} rev={rev} canEdit />
  const LANDED = [{ ...WINDOWS[0], end_time: '11:00:00' }, WINDOWS[1]]          // the server rows after OUR write landed
  const saveBtn = () => screen.getByRole('button', { name: 'Save DS windows' })

  it.each([
    ['uncertain result', () => replace.mockResolvedValue({ error: MSG, uncertain: true })],
    ['rejection', () => replace.mockRejectedValue(new Error('socket hang up'))],
  ])('%s, then the refresh shows our rows: not dirty, Save off, no conflict toast, no second write', async (_n, arrange) => {
    arrange()
    const { rerender } = render(ui(WINDOWS, 7))
    await saveDs()
    await settled()
    expect(saveBtn()).toBeEnabled()                       // still dirty until the refresh lands
    toastError.mockClear()
    rerender(ui(LANDED, 8))                               // the refresh: the write really did land
    expect(timeInputs()[1].value).toBe('11:00')
    expect(saveBtn()).toBeDisabled()
    expect(toastError).not.toHaveBeenCalled()
    expect(replace).toHaveBeenCalledTimes(1)
  })

  it('after that, a NEW edit saves normally (no stale conflict from the old baseline) with the new rev', async () => {
    replace.mockResolvedValueOnce({ error: MSG, uncertain: true }).mockResolvedValueOnce({ ok: true, rev: 9 })
    const { rerender } = render(ui(WINDOWS, 7))
    await saveDs()
    await settled()
    rerender(ui(LANDED, 8))
    toastError.mockClear()
    fireEvent.change(timeInputs()[1], { target: { value: '11:30' } })
    fireEvent.click(saveBtn())
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(2))
    expect(replace).toHaveBeenLastCalledWith('det-1', 'DS', [{ round_no: 1, start_time: '08:00', end_time: '11:30' }], 8)
    expect(toastError).not.toHaveBeenCalled()
  })

  it('a genuinely different server row under the dirty draft is still a conflict (the fix is not a mute)', async () => {
    replace.mockResolvedValue({ error: MSG, uncertain: true })
    const { rerender } = render(ui(WINDOWS, 7))
    await saveDs()
    await settled()
    rerender(ui([{ ...WINDOWS[0], start_time: '06:00:00' }, WINDOWS[1]], 8))        // someone else's rows, not ours
    fireEvent.click(saveBtn())
    await settled()
    expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/Another admin edited/))
    expect(replace).toHaveBeenCalledTimes(1)
  })
})

// router.refresh() is fire-and-forget (seconds on this surface), so the rev PROP is still the old one when
// the same admin saves again. The editor keeps the rev the last save returned and sends the larger of the
// two; the drafts stay keyed on the prop (server truth).
describe('RoundWindowsEditor — same admin, back-to-back saves before the refresh lands', () => {
  const dsInputs = () => [...document.querySelectorAll('input[type="time"]')].slice(0, 2) as HTMLInputElement[]
  const nsInput = () => document.querySelectorAll('input[type="time"]')[2] as HTMLInputElement
  const ui = (windows: InspectionRoundWindow[], rev: number) => (
    <RoundWindowsEditor detachmentId="det-1" roundWindows={windows} rev={rev} canEdit />
  )
  const saveShift = async (shift: 'DS' | 'NS', calls: number) => {
    fireEvent.click(screen.getByRole('button', { name: `Save ${shift} windows` }))
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(calls))
    await settled()
  }

  it('DS saves (RPC returns 8) with the prop still 7, then NS saves with expectedRev 8, no stale toast, draft intact', async () => {
    replace.mockResolvedValue({ ok: true, rev: 8 })
    render(ui(WINDOWS, 7))
    fireEvent.change(dsInputs()[1], { target: { value: '11:00' } })
    await saveShift('DS', 1)
    expect(replace).toHaveBeenLastCalledWith('det-1', 'DS', expect.anything(), 7)
    fireEvent.change(nsInput(), { target: { value: '21:00' } })
    await saveShift('NS', 2)
    expect(replace).toHaveBeenLastCalledWith('det-1', 'NS', [{ round_no: 1, start_time: '21:00', end_time: '22:00' }], 8)
    expect(toastError).not.toHaveBeenCalled()
    expect(nsInput().value).toBe('21:00')
  })

  it('DS saved twice before any rerender: the second call sends the returned rev', async () => {
    replace.mockResolvedValueOnce({ ok: true, rev: 8 }).mockResolvedValueOnce({ ok: true, rev: 9 })
    render(ui(WINDOWS, 7))
    fireEvent.change(dsInputs()[1], { target: { value: '11:00' } })
    await saveShift('DS', 1)
    fireEvent.change(dsInputs()[1], { target: { value: '11:30' } })
    await saveShift('DS', 2)
    expect(replace).toHaveBeenNthCalledWith(1, 'det-1', 'DS', expect.anything(), 7)
    expect(replace).toHaveBeenNthCalledWith(2, 'det-1', 'DS', expect.anything(), 8)
    fireEvent.change(dsInputs()[1], { target: { value: '12:00' } })
    await saveShift('DS', 3)
    expect(replace).toHaveBeenNthCalledWith(3, 'det-1', 'DS', expect.anything(), 9)
  })

  it('after the prop moves past the remembered rev (another admin), a save sends the prop', async () => {
    replace.mockResolvedValue({ ok: true, rev: 8 })
    const { rerender } = render(ui(WINDOWS, 7))
    fireEvent.change(dsInputs()[1], { target: { value: '11:00' } })
    await saveShift('DS', 1)
    rerender(ui(WINDOWS, 9))                       // someone else saved twice; the prop is ahead of what we remember
    fireEvent.change(nsInput(), { target: { value: '21:00' } })
    await saveShift('NS', 2)
    expect(replace).toHaveBeenLastCalledWith('det-1', 'NS', expect.anything(), 9)
  })

  it('a save after a LOCAL refusal (changed server rows under a dirty draft) works', async () => {
    replace.mockResolvedValue({ ok: true, rev: 9 })
    const THEIRS = WINDOWS.map((w) => (w.shift === 'DS' && w.round_no === 1 ? { ...w, start_time: '06:00:00' } : w))
    const { rerender } = render(ui(WINDOWS, 7))
    fireEvent.change(dsInputs()[1], { target: { value: '09:00' } })
    rerender(ui(THEIRS, 8))
    fireEvent.click(screen.getByRole('button', { name: 'Save DS windows' }))
    await settled()
    expect(replace).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Save DS windows' })).toBeDisabled()
    fireEvent.change(dsInputs()[1], { target: { value: '09:30' } })     // a fresh edit on top of theirs
    await saveShift('DS', 1)
    expect(replace).toHaveBeenCalledWith('det-1', 'DS', [{ round_no: 1, start_time: '06:00', end_time: '09:30' }], 8)
  })
})
