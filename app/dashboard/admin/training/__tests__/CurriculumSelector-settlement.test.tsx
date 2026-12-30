import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, configure, cleanup, act } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'
import type { TrainingCurriculum } from '@/types/training'

// Full-suite load can starve a 1s default wait; the awaited states are deterministic.
configure({ asyncUtilTimeout: 5000 })

// Rule S for CurriculumSelector. submit (create) is PUSH-ONLY: createCurriculum revalidates, so
// success → router.push ×1 and refresh ×0 (the push is the only router call); returned failure → neither; a REJECTED call →
// breadcrumb + message + refresh ×1 and never a push. submitRename: ok ×1, returned failure
// ×0, rejection ×1.
const h = vi.hoisted(() => ({
  refresh: vi.fn(), push: vi.fn(), breadcrumb: vi.fn(),
  createCurriculum: vi.fn(), updateCurriculum: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: h.push }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: h.breadcrumb }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('../actions', () => ({ createCurriculum: h.createCurriculum, updateCurriculum: h.updateCurriculum }))

import { CurriculumSelector } from '../CurriculumSelector'

const RAW = 'network-drop-xyz'
const curricula: TrainingCurriculum[] = [{
  id: 'c1', key: 'default', name: 'Default track', description: null, applies_to: 'new_guard',
  is_default: true, show_to_all: false, active: true,
  created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
}]

const msg = (t: string | RegExp) => waitFor(() => expect(screen.getByText(t)).toBeTruthy())
const rawAbsent = () => expect(screen.queryByText(new RegExp(RAW))).toBeNull()
const crumb = (label: string) => expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', `training:${label}`)

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.clearAllMocks()
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('CurriculumSelector.submit (create, push-only)', () => {
  const openWith = (list: TrainingCurriculum[]) => {
    const view = render(<CurriculumSelector curricula={list} selectedId="c1" canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'New curriculum' }))
    fireEvent.change(screen.getByPlaceholderText('foot_locker'), { target: { value: 'foot_locker' } })
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Foot Locker' } })
    return view
  }
  const open = () => openWith(curricula)
  const create = () => fireEvent.click(screen.getByRole('button', { name: 'Create' }))
  const created = () => waitFor(() => expect(h.createCurriculum).toHaveBeenCalledWith({
    key: 'foot_locker', name: 'Foot Locker', description: null, appliesTo: 'client', showToAll: false,
  }))
  const createSettled = () => waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled())

  it('ok → push ×1 to the new curriculum, refresh ×0, dialog closes', async () => {
    h.createCurriculum.mockResolvedValue({ ok: true, data: { id: 'c2' } })
    open(); create(); await created()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.push).toHaveBeenCalledWith('/dashboard/admin/training?curriculum=c2')
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('returned failure → error shown, push ×0, refresh ×0', async () => {
    h.createCurriculum.mockResolvedValue({ ok: false, error: 'Key already used' })
    open(); create(); await created()
    await msg('Key already used'); await createSettled()
    expect(h.push).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('rejects → message, breadcrumb, refresh ×1, push ×0', async () => {
    h.createCurriculum.mockRejectedValue(new Error(RAW))
    open(); create(); await created()
    await msg('Create failed — check your connection and try again. The curriculum may already exist.')
    await createSettled()
    rawAbsent(); crumb('create-curriculum')
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.push).not.toHaveBeenCalled()
    // the dialog stays open with what was typed, so a retry is one click
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByPlaceholderText('foot_locker')).toHaveValue('foot_locker')
    expect(screen.getByLabelText('Name')).toHaveValue('Foot Locker')
  })

  // Owner decision: after a rejected create the dialog stays open; before re-creating, the
  // refreshed list is checked for the same (normalized) name so a retry can't duplicate.
  const withFootLocker: TrainingCurriculum[] = [
    ...curricula, { ...curricula[0], id: 'c2', key: 'foot_locker', name: ' foot  LOCKER ', is_default: false },
  ]

  it('rejected create, then the refreshed list HAS the name → blocked with the open-it message, push ×0, create ×1', async () => {
    h.createCurriculum.mockRejectedValue(new Error(RAW))
    const { rerender } = openWith(curricula)
    create(); await created(); await createSettled()
    rerender(<CurriculumSelector curricula={withFootLocker} selectedId="c1" canEdit />)
    create()
    await msg('A curriculum named "Foot Locker" already exists — open it instead.')
    expect(h.createCurriculum).toHaveBeenCalledTimes(1)
    expect(h.push).not.toHaveBeenCalled()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('rejected create, name NOT in the list → the retry creates', async () => {
    h.createCurriculum.mockRejectedValueOnce(new Error(RAW)).mockResolvedValueOnce({ ok: true, data: { id: 'c2' } })
    openWith(curricula); create(); await created(); await createSettled(); create()
    await waitFor(() => expect(h.createCurriculum).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(h.push).toHaveBeenCalledWith('/dashboard/admin/training?curriculum=c2'))
  })

  it('a rejection, then a SUCCESS: reopening and creating the same name is not blocked by a stale flag', async () => {
    // Pins setLastRejected(false) on success: the guard compares against the refreshed list, which by now
    // HAS the name (the success created it), so a flag left set would block an intentional duplicate.
    h.createCurriculum.mockRejectedValueOnce(new Error(RAW))
      .mockResolvedValueOnce({ ok: true, data: { id: 'c2' } })
      .mockResolvedValueOnce({ ok: true, data: { id: 'c3' } })
    const { rerender } = openWith(curricula)
    create(); await created(); await createSettled()          // rejected: the guard is armed
    create()                                                  // the list still lacks the name → the retry creates
    await waitFor(() => expect(h.push).toHaveBeenCalledWith('/dashboard/admin/training?curriculum=c2'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(h.createCurriculum).toHaveBeenCalledTimes(2)
    rerender(<CurriculumSelector curricula={withFootLocker} selectedId="c1" canEdit />)   // the new curriculum is in the list now
    fireEvent.click(screen.getByRole('button', { name: 'New curriculum' }))        // form state is kept: same key + name
    create()
    await waitFor(() => expect(h.createCurriculum).toHaveBeenCalledTimes(3))
    expect(screen.queryByText(/already exists — open it instead/)).toBeNull()
    await waitFor(() => expect(h.push).toHaveBeenCalledWith('/dashboard/admin/training?curriculum=c3'))
  })

  it('a first create with a name that already exists is allowed (intentional duplicates)', async () => {
    h.createCurriculum.mockResolvedValue({ ok: true, data: { id: 'c3' } })
    openWith(withFootLocker); create()
    await waitFor(() => expect(h.createCurriculum).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(h.push).toHaveBeenCalledTimes(1))
  })

  it('editing the name after a rejection clears the guard', async () => {
    h.createCurriculum.mockRejectedValueOnce(new Error(RAW)).mockResolvedValueOnce({ ok: true, data: { id: 'c3' } })
    const { rerender } = openWith(curricula)
    create(); await created(); await createSettled()
    rerender(<CurriculumSelector curricula={withFootLocker} selectedId="c1" canEdit />)
    // a trailing space: React drops a change event whose value is identical to the current one,
    // and this still normalizes to the same name as the list entry
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Foot Locker ' } })
    create()
    await waitFor(() => expect(h.createCurriculum).toHaveBeenCalledTimes(2))
  })
})

// Rename acts on the loaded curriculum: while another one is still loading it must not be offered.
describe('CurriculumSelector while the picked curriculum loads', () => {
  // Catches a write on the loaded curriculum made while the picker already names another one.
  it('keeps naming the loaded curriculum, says which one is loading, and disables Rename until the page lands', async () => {
    const gate = holdNextRefresh(h.push)
    const two = [...curricula, { ...curricula[0], id: 'c2', key: 'two', name: 'Second track', is_default: false }]
    render(<RefreshGate><CurriculumSelector curricula={two} selectedId="c1" canEdit /></RefreshGate>)
    // awaited act: the push suspends inside the event, and a sync act would drop React's retry when the gate opens
    await act(async () => { fireEvent.change(screen.getByRole('combobox'), { target: { value: 'c2' } }) })
    await gate.started()
    expect(screen.getByRole('button', { name: 'Rename' })).toBeDisabled()
    expect(screen.getByRole('combobox')).toHaveValue('c1')
    expect(screen.getByRole('status')).toHaveTextContent('Loading Second track…')
    await gate.release()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Rename' })).toBeEnabled())
  })
})

describe('CurriculumSelector.submitRename', () => {
  const open = () => {
    render(<RefreshGate><CurriculumSelector curricula={curricula} selectedId="c1" canEdit /></RefreshGate>)
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed track' } })
  }
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  const saved = () => waitFor(() => expect(h.updateCurriculum).toHaveBeenCalledWith('c1', { name: 'Renamed track', description: null }))
  const saveSettled = () => waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())

  it('ok → dialog closes, refresh ×1, push ×0', async () => {
    h.updateCurriculum.mockResolvedValue({ ok: true })
    open(); save(); await saved()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.push).not.toHaveBeenCalled()
  })

  it('returned failure → error shown, refresh ×0', async () => {
    h.updateCurriculum.mockResolvedValue({ ok: false, error: 'Name taken' })
    open(); save(); await saved()
    await msg('Name taken'); await saveSettled()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('rejects → message, breadcrumb, refresh ×1', async () => {
    h.updateCurriculum.mockRejectedValue(new Error(RAW))
    open(); save(); await saved()
    await msg('Rename failed — check your connection and try again. The new name may already be saved.')
    await saveSettled()
    rawAbsent(); crumb('rename-curriculum')
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.push).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByLabelText('Name')).toHaveValue('Renamed track')
  })

  // A second Save click while the recovery refresh is in flight would rename against the stale curriculum list: Save stays locked until the
  // refreshed list lands, which holds only when the refresh runs inside the form's transition. (After an ok the dialog closes, so nothing is left to lock.)
  it('rejects → Save stays locked until the recovery refresh lands', async () => {
    h.updateCurriculum.mockRejectedValue(new Error(RAW))
    const gate = holdNextRefresh(h.refresh)
    open(); save(); await saved(); await gate.started()
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled()
    await gate.release()
    await saveSettled()
  })
})

// Recovery refreshes go through useSafeRefresh: with the server unreachable a rejected write must not refresh (Next 16.4.3 would
// hard-reload the page and drop the typed form); it shows the connection toast and keeps the failure text and the typed fields.
describe('recovery refresh with the server unreachable', () => {
  const connectionToast = (text: string) =>
    waitFor(() => expect(toast.error).toHaveBeenCalledWith(text, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))

  it('rejected create: no refresh, the unsaved-edits toast, the dialog keeps its failure text and typed fields', async () => {
    ping.setReachable(false)
    h.createCurriculum.mockRejectedValue(new Error(RAW))
    render(<CurriculumSelector curricula={curricula} selectedId="c1" canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'New curriculum' }))
    fireEvent.change(screen.getByPlaceholderText('foot_locker'), { target: { value: 'foot_locker' } })
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Foot Locker' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await msg('Create failed — check your connection and try again. The curriculum may already exist.')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled())
    await connectionToast(UNSAVED_EDITS_TOAST_TEXT)
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Name')).toHaveValue('Foot Locker')
  })

  it('rejected rename: no refresh, the unsaved-edits toast, the typed name stays; a returned error afterwards still re-reads', async () => {
    ping.setReachable(false)
    h.updateCurriculum.mockRejectedValueOnce(new Error(RAW))
    render(<CurriculumSelector curricula={curricula} selectedId="c1" canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed track' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await msg('Rename failed — check your connection and try again. The new name may already be saved.')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
    await connectionToast(UNSAVED_EDITS_TOAST_TEXT)
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Name')).toHaveValue('Renamed track')
    ping.setReachable(true)
    h.updateCurriculum.mockResolvedValueOnce({ ok: false, error: 'Name taken' })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await msg('Name taken')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })
})
