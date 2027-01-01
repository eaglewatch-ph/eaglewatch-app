import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render as rtlRender, screen, fireEvent, waitFor, configure, cleanup } from '@testing-library/react'
import type { ReactElement } from 'react'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

// Full-suite load can starve a 1s default wait; the awaited states are deterministic.
configure({ asyncUtilTimeout: 5000 })

// Rule S for the Training settings cards and the retro exemptions panel. None of these
// actions is on list W, so: success → router.refresh ×1; returned failure → the server's
// error toast and refresh ×0; a REJECTED call → breadcrumb + the matrix message (never the
// raw error) via the card's existing error surface (sonner toast) + refresh ×1.
const h = vi.hoisted(() => ({
  refresh: vi.fn(), push: vi.fn(), breadcrumb: vi.fn(), toastError: vi.fn(), toastSuccess: vi.fn(), toastDismiss: vi.fn(),
  setTrainingGateMode: vi.fn(), setRetroEnforcementMode: vi.fn(), setCurriculumRetroEnforced: vi.fn(),
  setRetroGraceDays: vi.fn(), setRetroScheduledHardAt: vi.fn(), setRefresherDueSoonDays: vi.fn(),
  addRetroExemption: vi.fn(), removeRetroExemption: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: h.push }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: h.breadcrumb }))
vi.mock('sonner', () => ({ toast: { error: h.toastError, success: h.toastSuccess, dismiss: h.toastDismiss } }))
vi.mock('../actions', () => ({
  setTrainingGateMode: h.setTrainingGateMode, setRetroEnforcementMode: h.setRetroEnforcementMode,
  setCurriculumRetroEnforced: h.setCurriculumRetroEnforced, setRetroGraceDays: h.setRetroGraceDays,
  setRetroScheduledHardAt: h.setRetroScheduledHardAt, setRefresherDueSoonDays: h.setRefresherDueSoonDays,
  addRetroExemption: h.addRetroExemption, removeRetroExemption: h.removeRetroExemption,
}))
// The real picker queries Supabase; a button that picks detachment d9 is enough here.
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange?: (d: { id: string; name: string } | null) => void }) => (
    <button onClick={() => onChange?.({ id: 'd9', name: 'Det Nine' })}>Pick detachment</button>
  ),
}))
vi.mock('../RetroLockPreviewPanel', () => ({ RetroLockPreviewPanel: () => null }))

import { TrainingGateSettingsCard } from '../TrainingGateSettingsCard'
import { RetroEnforcementSettingsCard } from '../RetroEnforcementSettingsCard'
import { RefresherReminderSettingsCard } from '../RefresherReminderSettingsCard'
import { RetroExemptionsPanel } from '../RetroExemptionsPanel'

// Every card renders next to the refresh gate (a suspendable sibling): the gate tests below hold the refreshed rows back through it.
function render(ui: ReactElement) {
  const view = rtlRender(<RefreshGate>{ui}</RefreshGate>)
  return { ...view, rerender: (next: ReactElement) => view.rerender(<RefreshGate>{next}</RefreshGate>) }
}

// The action's reply when nothing is written until these counts come back.
const ask = (locked: number, newlyLocked: number, savedGrace = 7) =>
  ({ ok: false as const, error: 'Confirm this change first. Nothing was changed.', confirm: { locked, newlyLocked, savedGrace } })
const RAW = 'network-drop-xyz'
const SAVE_MSG = 'Save failed — check your connection and try again. The setting may already be saved.'
const ADD_MSG = 'Add failed — check your connection and try again. The exemption may already be added.'
const REMOVE_MSG = 'Remove failed — check your connection and try again. The exemption may already be removed.'

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.clearAllMocks()
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

const crumb = (label: string) => expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', `training:${label}`)
const rawAbsent = () => {
  for (const call of h.toastError.mock.calls) expect(String(call[0])).not.toContain(RAW)
  expect(screen.queryByText(new RegExp(RAW))).toBeNull()
}

interface Cells {
  action: ReturnType<typeof vi.fn>
  /** render + click through to the write, confirm box included */
  run: () => void | Promise<void>
  called: () => void
  /** a control that is `disabled={isSaving}` and re-enables when the transition ends */
  settled: () => Promise<void>
  label: string
  message: string
}

const lockedOnCard = () => [...document.querySelectorAll(':disabled')].filter((el) => !el.closest('[role="alertdialog"]')).length
const confirmWith = async (name: string) => fireEvent.click(await dialogBtn(name))

// One describe per handler: cells (a) ok (b) returned failure (c) rejection.
function cells(name: string, c: Cells) {
  describe(name, () => {
    it('ok → refresh ×1', async () => {
      c.action.mockResolvedValue({ ok: true })
      await c.run(); await waitFor(c.called); await c.settled()
      expect(h.refresh).toHaveBeenCalledTimes(1)
      expect(h.toastSuccess).toHaveBeenCalledTimes(1)
      expect(h.toastError).not.toHaveBeenCalled()
      expect(h.push).not.toHaveBeenCalled()
    })

    it('returned failure → server error toast, refresh ×0', async () => {
      c.action.mockResolvedValue({ ok: false, error: 'Admins only' })
      await c.run(); await waitFor(c.called); await c.settled()
      expect(h.toastError).toHaveBeenCalledWith('Admins only')
      expect(h.refresh).not.toHaveBeenCalled()
      expect(h.toastSuccess).not.toHaveBeenCalled()
    })

    it('rejects → message, breadcrumb, refresh ×1', async () => {
      c.action.mockRejectedValue(new Error(RAW))
      await c.run(); await waitFor(c.called); await c.settled()
      expect(h.toastError).toHaveBeenCalledWith(c.message)
      rawAbsent(); crumb(c.label)
      expect(h.refresh).toHaveBeenCalledTimes(1)
      expect(h.toastSuccess).not.toHaveBeenCalled()
      expect(h.push).not.toHaveBeenCalled()
    })

    // A second click while the refreshed rows are in flight would write against the stale settings: the card's controls stay disabled until the
    // refreshed rows land, which holds only when the refresh runs inside the card's own transition (ok and rejected both repaint).
    const lockHolds = async () => {
      const gate = holdNextRefresh(h.refresh)
      await c.run(); await waitFor(c.called); await gate.started()
      const during = lockedOnCard()
      await gate.release(); await c.settled()
      expect(during).toBeGreaterThan(lockedOnCard())
    }

    it('ok → the controls stay locked until the refreshed rows land', async () => {
      c.action.mockResolvedValue({ ok: true })
      await lockHolds()
    })

    it('rejects → the controls stay locked until the recovery refresh lands', async () => {
      c.action.mockRejectedValue(new Error(RAW))
      await lockHolds()
    })

    it('rejects with the server unreachable → no refresh, the connection toast is shown, the failure text stays', async () => {
      ping.setReachable(false)
      c.action.mockRejectedValue(new Error(RAW))
      await c.run(); await waitFor(c.called); await c.settled()
      await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
      await settleProbes()
      expect(h.toastError).toHaveBeenCalledWith(c.message)
      expect(h.refresh).not.toHaveBeenCalled()
    })
  })
}

// ---- TrainingGateSettingsCard.apply ------------------------------------------------------
const gate = () => render(
  <TrainingGateSettingsCard mode="off" inProcessIncomplete={4} deployedIncomplete={2} hasPublishedRequired />,
)
const gateSettled = () => waitFor(() => expect(screen.getByRole('button', { name: 'Soft' })).toBeEnabled())

cells('TrainingGateSettingsCard.apply (soft)', {
  action: h.setTrainingGateMode,
  run: () => { gate(); fireEvent.click(screen.getByRole('button', { name: 'Soft' })) },
  called: () => expect(h.setTrainingGateMode).toHaveBeenCalledWith('soft'),
  settled: gateSettled, label: 'gate-mode', message: SAVE_MSG,
})
cells('TrainingGateSettingsCard.apply (hard, via the confirm panel)', {
  action: h.setTrainingGateMode,
  run: async () => {
    gate()
    fireEvent.click(screen.getByRole('button', { name: 'Hard' }))
    expect(h.setTrainingGateMode).not.toHaveBeenCalled() // confirmation first
    await confirmWith('Turn on hard gate')
  },
  called: () => expect(h.setTrainingGateMode).toHaveBeenCalledWith('hard'),
  settled: gateSettled, label: 'gate-mode', message: SAVE_MSG,
})

// ---- RetroEnforcementSettingsCard --------------------------------------------------------
const retro = (over: { scheduledHardAt?: string | null; graceDays?: number } = {}) => render(
  <RetroEnforcementSettingsCard
    mode="off" graceDays={over.graceDays ?? 7}
    curricula={[{ id: 'c1', name: 'Default track', isDefault: true, retroEnforced: false }]}
    impact={{ locked: 0, withinGrace: 0, compliant: 0, lockedGuards: [] }}
    exemptions={[]} enforcedCurricula={[]}
    scheduledHardAt={over.scheduledHardAt ?? null}
  />,
)
const retroSettled = () => waitFor(() => expect(screen.getByRole('button', { name: 'Soft' })).toBeEnabled())
const SCHEDULED = '2026-11-01T00:00:00.000Z'

cells('RetroEnforcementSettingsCard.applyMode (soft)', {
  action: h.setRetroEnforcementMode,
  run: () => { retro(); fireEvent.click(screen.getByRole('button', { name: 'Soft' })) },
  called: () => expect(h.setRetroEnforcementMode).toHaveBeenCalledWith('soft'),
  settled: retroSettled, label: 'retro-mode', message: SAVE_MSG,
})
cells('RetroEnforcementSettingsCard.applyMode (hard, via the confirm panel)', {
  action: h.setRetroEnforcementMode,
  run: async () => {
    h.setRetroEnforcementMode.mockResolvedValueOnce(ask(3, 3)) // the first click asks; the cell's reply answers the confirm
    retro()
    fireEvent.click(screen.getByRole('button', { name: 'Hard' }))
    await confirmWith('Turn on hard enforcement')
  },
  called: () => expect(h.setRetroEnforcementMode).toHaveBeenLastCalledWith('hard', { locked: 3, newlyLocked: 3, savedGrace: 7 }),
  settled: retroSettled, label: 'retro-mode', message: SAVE_MSG,
})
cells('RetroEnforcementSettingsCard.toggleCurriculum', {
  action: h.setCurriculumRetroEnforced,
  run: () => { retro(); fireEvent.click(screen.getByRole('checkbox')) },
  called: () => expect(h.setCurriculumRetroEnforced).toHaveBeenCalledWith('c1', true, undefined),
  settled: () => waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled()),
  label: 'retro-curriculum', message: SAVE_MSG,
})
cells('RetroEnforcementSettingsCard.saveGrace', {
  action: h.setRetroGraceDays,
  run: () => {
    retro()
    fireEvent.change(screen.getByLabelText('Grace period (days)'), { target: { value: '14' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0])
  },
  called: () => expect(h.setRetroGraceDays).toHaveBeenCalledWith(14, undefined),
  settled: () => waitFor(() => expect(screen.getByLabelText('Grace period (days)')).toBeEnabled()),
  label: 'retro-grace', message: SAVE_MSG,
})
cells('RetroEnforcementSettingsCard.saveSchedule (00:00 UTC ISO preserved)', {
  action: h.setRetroScheduledHardAt,
  run: async () => {
    retro()
    fireEvent.change(screen.getByLabelText(/Automatic switch to hard on/), { target: { value: '2026-11-01' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[1])
    await confirmWith('Schedule the switch')
  },
  called: () => expect(h.setRetroScheduledHardAt).toHaveBeenCalledWith(SCHEDULED),
  settled: () => waitFor(() => expect(screen.getByLabelText(/Automatic switch to hard on/)).toBeEnabled()),
  label: 'retro-schedule', message: SAVE_MSG,
})
cells('RetroEnforcementSettingsCard.clearSchedule', {
  action: h.setRetroScheduledHardAt,
  run: () => { retro({ scheduledHardAt: SCHEDULED }); fireEvent.click(screen.getByRole('button', { name: 'Clear' })) },
  called: () => expect(h.setRetroScheduledHardAt).toHaveBeenCalledWith(null),
  settled: () => waitFor(() => expect(screen.getByLabelText(/Automatic switch to hard on/)).toBeEnabled()),
  label: 'retro-schedule-clear', message: SAVE_MSG,
})

// ---- RefresherReminderSettingsCard.save --------------------------------------------------
cells('RefresherReminderSettingsCard.save', {
  action: h.setRefresherDueSoonDays,
  run: () => {
    render(<RefresherReminderSettingsCard dueSoonDays={30} />)
    fireEvent.change(screen.getByLabelText('Remind this many days ahead'), { target: { value: '14' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  },
  called: () => expect(h.setRefresherDueSoonDays).toHaveBeenCalledWith(14),
  settled: () => waitFor(() => expect(screen.getByLabelText('Remind this many days ahead')).toBeEnabled()),
  label: 'refresher-days', message: SAVE_MSG,
})

// ---- RetroExemptionsPanel ----------------------------------------------------------------
const panel = (mode: 'off' | 'soft' | 'hard' = 'soft') => render(
  <RetroExemptionsPanel
    mode={mode}
    enforcedCurricula={[{ id: 'c1', name: 'Default track' }]}
    exemptions={[{ id: 'x1', curriculumId: 'c1', curriculumName: 'Default track', detachmentId: 'd1', detachmentName: 'Det One', reason: null }]}
  />,
)
const panelSettled = () => waitFor(() => expect(screen.getByRole('button', { name: 'Add exemption' })).toBeEnabled())

cells('RetroExemptionsPanel.add', {
  action: h.addRetroExemption,
  run: () => {
    panel()
    fireEvent.click(screen.getByRole('button', { name: 'Pick detachment' }))
    fireEvent.change(screen.getByPlaceholderText('Reason (optional)'), { target: { value: 'Client request' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add exemption' }))
  },
  called: () => expect(h.addRetroExemption).toHaveBeenCalledWith('c1', 'd9', 'Client request'),
  settled: panelSettled, label: 'exemption-add', message: ADD_MSG,
})
cells('RetroExemptionsPanel.remove', {
  action: h.removeRetroExemption,
  run: async () => { panel(); fireEvent.click(screen.getByRole('button', { name: 'Remove exemption' })); await confirmWith('Remove exemption') },
  called: () => expect(h.removeRetroExemption).toHaveBeenCalledWith('x1'),
  settled: panelSettled, label: 'exemption-remove', message: REMOVE_MSG,
})

// ---- Mode toggles follow the server after a rejected-but-landed write --------------------
// A rejection repaints (router.refresh), which re-renders the page with the server's mode.
// The card seeds `current` from the prop once, so it must re-sync when the prop changes —
// otherwise the toggle shows the stale mode and clicking it is a no-op.
describe('mode toggles follow the refreshed mode prop', () => {
  it('TrainingGateSettingsCard: reject → new mode prop → toggle follows, confirm panel closes', async () => {
    h.setTrainingGateMode.mockRejectedValue(new Error(RAW))
    const props = { inProcessIncomplete: 4, deployedIncomplete: 2, hasPublishedRequired: true }
    const { rerender } = render(<TrainingGateSettingsCard mode="off" {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Hard' }))
    await confirmWith('Turn on hard gate')
    await waitFor(() => expect(h.setTrainingGateMode).toHaveBeenCalledWith('hard'))
    await gateSettled()
    expect(h.refresh).toHaveBeenCalledTimes(1)
    // the write landed: the refreshed page hands the card mode="hard"
    expect(screen.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true')
    rerender(<TrainingGateSettingsCard mode="hard" {...props} />)
    expect(screen.getByRole('button', { name: 'Hard' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('RetroEnforcementSettingsCard: reject → new mode prop → toggle follows, confirm panel closes', async () => {
    h.setRetroEnforcementMode.mockResolvedValueOnce(ask(3, 3)).mockRejectedValue(new Error(RAW))
    const view = (mode: 'off' | 'soft' | 'hard') => (
      <RetroEnforcementSettingsCard
        mode={mode} graceDays={7}
        curricula={[{ id: 'c1', name: 'Default track', isDefault: true, retroEnforced: false }]}
        impact={{ locked: 0, withinGrace: 0, compliant: 0, lockedGuards: [] }}
        exemptions={[]} enforcedCurricula={[]} scheduledHardAt={null}
      />
    )
    const { rerender } = render(view('off'))
    fireEvent.click(screen.getByRole('button', { name: 'Hard' }))
    await confirmWith('Turn on hard enforcement')
    await waitFor(() => expect(h.setRetroEnforcementMode).toHaveBeenLastCalledWith('hard', { locked: 3, newlyLocked: 3, savedGrace: 7 }))
    await retroSettled()
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true')
    rerender(view('hard'))
    expect(screen.getByRole('button', { name: 'Hard' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
})

describe('mode toggles show the saved mode right away on success (before the refreshed prop lands)', () => {
  it('TrainingGateSettingsCard: soft ok → Soft pressed', async () => {
    h.setTrainingGateMode.mockResolvedValue({ ok: true })
    gate()
    fireEvent.click(screen.getByRole('button', { name: 'Soft' }))
    await waitFor(() => expect(h.setTrainingGateMode).toHaveBeenCalledWith('soft'))
    await gateSettled()
    expect(screen.getByRole('button', { name: 'Soft' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('RetroEnforcementSettingsCard: soft ok → Soft pressed', async () => {
    h.setRetroEnforcementMode.mockResolvedValue({ ok: true })
    retro()
    fireEvent.click(screen.getByRole('button', { name: 'Soft' }))
    await waitFor(() => expect(h.setRetroEnforcementMode).toHaveBeenCalledWith('soft'))
    await retroSettled()
    expect(screen.getByRole('button', { name: 'Soft' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'false')
  })
})

// ---- A returned error after an unreachable rejection still re-reads --------------------------
// The earlier rejected write may have landed; none of these actions revalidate, so a returned error must run the owed refresh.
describe('owed refresh after a returned error', () => {
  it('TrainingGateSettingsCard: unreachable rejection, then a returned error → one refresh once the server answers', async () => {
    ping.setReachable(false)
    h.setTrainingGateMode.mockRejectedValueOnce(new Error(RAW))
    gate(); fireEvent.click(screen.getByRole('button', { name: 'Soft' }))
    await waitFor(() => expect(h.setTrainingGateMode).toHaveBeenCalledTimes(1)); await gateSettled()
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    h.setTrainingGateMode.mockResolvedValueOnce({ ok: false, error: 'Admins only' })
    fireEvent.click(screen.getByRole('button', { name: 'Soft' }))
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('Admins only'))
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('RefresherReminderSettingsCard: unreachable rejection keeps the typed days (unsaved-edits toast); a returned error then re-reads', async () => {
    ping.setReachable(false)
    h.setRefresherDueSoonDays.mockRejectedValueOnce(new Error(RAW))
    render(<RefresherReminderSettingsCard dueSoonDays={30} />)
    fireEvent.change(screen.getByLabelText('Remind this many days ahead'), { target: { value: '14' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.getByLabelText('Remind this many days ahead')).toBeEnabled())
    expect(screen.getByLabelText('Remind this many days ahead')).toHaveValue(14)
    expect(h.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    h.setRefresherDueSoonDays.mockResolvedValueOnce({ ok: false, error: 'Too many days' })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('Too many days'))
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('RetroExemptionsPanel: unreachable add keeps the typed reason; a returned remove error then re-reads', async () => {
    ping.setReachable(false)
    h.addRetroExemption.mockRejectedValueOnce(new Error(RAW))
    panel()
    fireEvent.click(screen.getByRole('button', { name: 'Pick detachment' }))
    fireEvent.change(screen.getByPlaceholderText('Reason (optional)'), { target: { value: 'Client request' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add exemption' }))
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await panelSettled()
    expect(screen.getByPlaceholderText('Reason (optional)')).toHaveValue('Client request')
    expect(h.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    h.removeRetroExemption.mockResolvedValueOnce({ ok: false, error: 'Not allowed' })
    fireEvent.click(screen.getByRole('button', { name: 'Remove exemption' }))
    await confirmWith('Remove exemption')
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('Not allowed'))
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('RetroEnforcementSettingsCard: an unreachable grace save says the typed value is still here', async () => {
    ping.setReachable(false)
    h.setRetroGraceDays.mockRejectedValueOnce(new Error(RAW))
    retro()
    fireEvent.change(screen.getByLabelText('Grace period (days)'), { target: { value: '14' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0])
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.getByLabelText('Grace period (days)')).toBeEnabled())
    expect(screen.getByLabelText('Grace period (days)')).toHaveValue(14)
    expect(h.refresh).not.toHaveBeenCalled()
  })
})

// ---- Confirm boxes ---------------------------------------------------------------------------
describe('confirm boxes', () => {
  // Cancel wrote anyway: guards were locked out, or a switch to hard was scheduled, by a box the admin closed.
  it.each([
    ['the hard completion gate', () => { gate(); fireEvent.click(screen.getByRole('button', { name: 'Hard' })) }, h.setTrainingGateMode],
    ['a scheduled switch', () => {
      retro()
      fireEvent.change(screen.getByLabelText(/Automatic switch to hard on/), { target: { value: '2026-11-01' } })
      fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[1])
    }, h.setRetroScheduledHardAt],
    ['removing an exemption', () => { panel(); fireEvent.click(screen.getByRole('button', { name: 'Remove exemption' })) }, h.removeRetroExemption],
  ] as const)('Cancel on %s calls no action', async (_name, open, action) => {
    open()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(action).not.toHaveBeenCalled()
  })

  // The schedule box named no date, or a time the sweep does not run at.
  it('the schedule box names the picked date and the sweep hour', async () => {
    retro()
    fireEvent.change(screen.getByLabelText(/Automatic switch to hard on/), { target: { value: '2026-11-01' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[1])
    const box = await dialog()
    expect(box).toHaveTextContent('around 11:00 AM (Manila time) on November 1, 2026')
    expect(box).toHaveTextContent('It only switches from Soft, and the mode is Off now.')
  })

  // A box left open over a mode that changed underneath it would write against the old screen.
  it('a new mode prop closes a box still waiting', async () => {
    const props = { inProcessIncomplete: 4, deployedIncomplete: 2, hasPublishedRequired: true }
    const { rerender } = render(<TrainingGateSettingsCard mode="off" {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Hard' }))
    await dialog()
    rerender(<TrainingGateSettingsCard mode="soft" {...props} />)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(h.setTrainingGateMode).not.toHaveBeenCalled()
  })
})

// ---- Hard mode: a write that can lock guards out asks first ----------------------------------
describe('hard mode: ticking a curriculum or shortening the grace period', () => {
  const card = (mode: 'soft' | 'hard' = 'hard') => render(
    <RetroEnforcementSettingsCard
      mode={mode} graceDays={7}
      curricula={[
        { id: 'c1', name: 'Default track', isDefault: true, retroEnforced: false },
        { id: 'c2', name: 'Fire safety', isDefault: false, retroEnforced: true },
      ]}
      impact={{ locked: 4, withinGrace: 0, compliant: 0, lockedGuards: [] }}
      exemptions={[]} enforcedCurricula={[]} scheduledHardAt={null}
    />,
  )
  const box = (name: RegExp) => screen.getByRole('checkbox', { name })
  const graceInput = () => screen.getByLabelText('Grace period (days)')
  const tick = () => fireEvent.click(box(/Default track/))
  const saveGraceOf = (days: string) => {
    fireEvent.change(graceInput(), { target: { value: days } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0])
  }
  const RESTRICTED = 'Restricted means everything except sound-off, DTR, settings, notifications, and training is blocked until they comply.'

  beforeEach(() => {
    // mockReset drops a one-off reply an earlier case left unread.
    h.setCurriculumRetroEnforced.mockReset().mockResolvedValue({ ok: true })
    h.setRetroGraceDays.mockReset().mockResolvedValue({ ok: true })
  })

  // One tick locked guards out on their next request, with no warning and no number.
  it('ticking asks first: the box shows the counts and the confirm sends them back', async () => {
    h.setCurriculumRetroEnforced.mockResolvedValueOnce(ask(5, 1))
    card(); tick()
    const open = await dialog()
    expect(h.setCurriculumRetroEnforced.mock.calls).toEqual([['c1', true, undefined]])
    expect(open).toHaveTextContent('1 more guard will be restricted at once, 5 in total.')
    expect(open).toHaveTextContent(RESTRICTED)
    // Behind the open box the page is hidden from role queries.
    expect(screen.getByRole('checkbox', { name: /Default track/, hidden: true })).not.toBeChecked()
    expect(h.toastSuccess).not.toHaveBeenCalled()
    expect(h.toastError).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
    await confirmWith('Enforce curriculum')
    await waitFor(() => expect(h.setCurriculumRetroEnforced).toHaveBeenLastCalledWith('c1', true, { locked: 5, newlyLocked: 1 }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  // The card's own copy said Soft while the saved mode had become Hard, so it wrote without asking.
  it('a card still showing Soft opens the box when the server asks', async () => {
    h.setCurriculumRetroEnforced.mockResolvedValueOnce(ask(5, 1))
    card('soft'); tick()
    expect(await dialog()).toHaveTextContent('1 more guard will be restricted at once, 5 in total.')
    expect(h.toastError).not.toHaveBeenCalled()
  })

  // A shorter grace period did the same to everyone between the old and the new number of days.
  it('a shorter grace period asks first, and the box shows both periods and the counts', async () => {
    h.setRetroGraceDays.mockResolvedValueOnce(ask(4, 4))
    card(); saveGraceOf('1')
    const open = await dialog()
    expect(h.setRetroGraceDays.mock.calls).toEqual([[1, undefined]])
    expect(open).toHaveTextContent('The grace period goes from 7 days to 1 day. 4 more guards will be restricted at once, 4 in total.')
    await confirmWith('Shorten grace period')
    await waitFor(() => expect(h.setRetroGraceDays).toHaveBeenLastCalledWith(1, { locked: 4, newlyLocked: 4 }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  // The card showed 7 days after another admin had saved 14: 10 looked longer, and the box would have named the wrong period.
  it('the box names the saved grace period, not the one the card was opened with', async () => {
    h.setRetroGraceDays.mockResolvedValueOnce(ask(4, 2, 14))
    card(); saveGraceOf('10')
    expect(await dialog()).toHaveTextContent('The grace period goes from 14 days to 10 days.')
  })

  // Counts that moved while the box was open were written over, or the box closed as if the change was saved.
  it('counts that changed before the confirm keep the box open with the new ones', async () => {
    h.setCurriculumRetroEnforced.mockResolvedValueOnce(ask(5, 1)).mockResolvedValueOnce(ask(8, 4))
    card(); tick(); await dialog()
    await confirmWith('Enforce curriculum')
    await waitFor(async () => expect(await dialog()).toHaveTextContent('4 more guards will be restricted at once, 8 in total.'))
    expect(h.toastSuccess).not.toHaveBeenCalled()
    await confirmWith('Enforce curriculum')
    await waitFor(() => expect(h.setCurriculumRetroEnforced).toHaveBeenLastCalledWith('c1', true, { locked: 8, newlyLocked: 4 }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  // Cancel wrote anyway, or threw away what the admin had typed.
  it.each([
    ['ticking', tick, () => expect(box(/Default track/)).not.toBeChecked()],
    ['a shorter grace period', () => saveGraceOf('1'), () => expect(graceInput()).toHaveValue(1)],
  ] as const)('Cancel after %s sends nothing more', async (_name, open, kept) => {
    h.setCurriculumRetroEnforced.mockResolvedValue(ask(3, 0))
    h.setRetroGraceDays.mockResolvedValue(ask(3, 0))
    card(); open()
    expect(await dialog()).toHaveTextContent('Nobody more is restricted today (3 guards restricted in total).')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(h.setCurriculumRetroEnforced.mock.calls.length + h.setRetroGraceDays.mock.calls.length).toBe(1)
    kept()
  })

  // A question in front of a change that restricts nobody new is noise the admin learns to click through.
  it.each([
    ['ticking in Soft', 'soft', tick, () => expect(h.setCurriculumRetroEnforced).toHaveBeenCalledWith('c1', true, undefined)],
    ['unticking in Hard', 'hard', () => fireEvent.click(box(/Fire safety/)), () => expect(h.setCurriculumRetroEnforced).toHaveBeenCalledWith('c2', false)],
    ['a longer grace period in Hard', 'hard', () => saveGraceOf('21'), () => expect(h.setRetroGraceDays).toHaveBeenCalledWith(21, undefined)],
  ] as const)('%s saves at once', async (_name, mode, act, wrote) => {
    card(mode); act()
    await waitFor(wrote)
    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
})

describe('hard mode: switching the mode to Hard', () => {
  // The page loaded with 4 locked guards and a 7-day period.
  const card = () => render(
    <RetroEnforcementSettingsCard
      mode="off" graceDays={7}
      curricula={[{ id: 'c1', name: 'Default track', isDefault: true, retroEnforced: true }]}
      impact={{ locked: 4, withinGrace: 0, compliant: 0, lockedGuards: [] }}
      exemptions={[]} enforcedCurricula={[]} scheduledHardAt={null}
    />,
  )
  // `hidden`: behind the open box the page is hidden from role queries.
  const pressed = (name: 'Off' | 'Hard') => screen.getByRole('button', { name, hidden: true }).getAttribute('aria-pressed')
  const pickHard = () => fireEvent.click(screen.getByRole('button', { name: 'Hard' }))

  beforeEach(() => { h.setRetroEnforcementMode.mockReset().mockResolvedValue({ ok: true }) })

  // The box named the page-load number while more guards had gone past the grace period since.
  it('asks with the server’s number and period, keeps the old mode, and the confirm sends both back', async () => {
    h.setRetroEnforcementMode.mockResolvedValueOnce(ask(9, 9, 14))
    card(); pickHard()
    const open = await dialog()
    expect(h.setRetroEnforcementMode.mock.calls).toEqual([['hard', undefined]])
    expect(open).toHaveTextContent('9 guards are already past the 14-day grace period and will be restricted at once: everything except sound-off, DTR, settings, notifications, and training is blocked until they comply.')
    expect([pressed('Off'), pressed('Hard')]).toEqual(['true', 'false'])
    expect(h.toastSuccess).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
    await confirmWith('Turn on hard enforcement')
    await waitFor(() => expect(h.setRetroEnforcementMode).toHaveBeenLastCalledWith('hard', { locked: 9, newlyLocked: 9, savedGrace: 14 }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect([pressed('Off'), pressed('Hard')]).toEqual(['false', 'true'])
  })

  // A box reading "0 guards ... will be restricted" tells the admin nothing about what Hard does from tomorrow.
  it('with nobody past the period it still asks, and says what happens from then on', async () => {
    h.setRetroEnforcementMode.mockResolvedValueOnce(ask(0, 0))
    card(); pickHard()
    expect(await dialog()).toHaveTextContent('No guard is past the 7-day grace period today, so nobody is restricted at once. From then on,')
  })

  // Counts that moved while the box was open were written over, or the box closed as if Hard was on.
  it('counts that changed before the confirm keep the box open with the new ones', async () => {
    h.setRetroEnforcementMode.mockResolvedValueOnce(ask(5, 5)).mockResolvedValueOnce(ask(8, 8))
    card(); pickHard(); await dialog()
    await confirmWith('Turn on hard enforcement')
    await waitFor(async () => expect(await dialog()).toHaveTextContent('8 guards are already past the 7-day grace period'))
    expect([pressed('Off'), pressed('Hard')]).toEqual(['true', 'false'])
    expect(h.toastSuccess).not.toHaveBeenCalled()
    await confirmWith('Turn on hard enforcement')
    await waitFor(() => expect(h.setRetroEnforcementMode).toHaveBeenLastCalledWith('hard', { locked: 8, newlyLocked: 8, savedGrace: 7 }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  // Cancel switched anyway, or left the toggle showing Hard.
  it('Cancel sends nothing more and keeps the old mode', async () => {
    h.setRetroEnforcementMode.mockResolvedValueOnce(ask(5, 5))
    card(); pickHard()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(h.setRetroEnforcementMode).toHaveBeenCalledTimes(1)
    expect([pressed('Off'), pressed('Hard')]).toEqual(['true', 'false'])
  })
})
