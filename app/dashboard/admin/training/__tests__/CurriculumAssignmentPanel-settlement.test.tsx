import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, configure, within, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import type { CurriculumAssignmentsView } from '../loader'

// Full-suite load can starve a 1s default wait; the awaited states are deterministic.
configure({ asyncUtilTimeout: 5000 })

// Rule S for every CurriculumAssignmentPanel write: success → refresh ×1; returned failure
// → ×0 (×1 only for bulkSetCadence, which can write some targets before failing); a REJECTED
// call → breadcrumb + the matrix message (never the raw error) + refresh ×1. The cadence
// preview is a read: a returned failure or rejection refreshes ×0 and never calls the write.
const h = vi.hoisted(() => ({
  refresh: vi.fn(), push: vi.fn(), breadcrumb: vi.fn(),
  addCurriculumAssignment: vi.fn(), removeCurriculumAssignment: vi.fn(),
  setAssignmentCadence: vi.fn(), clearAssignmentCadence: vi.fn(),
  setModuleCadence: vi.fn(), clearModuleCadence: vi.fn(),
  bulkSetCadence: vi.fn(), previewCadenceImpact: vi.fn(), previewCadenceClear: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: h.push }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: h.breadcrumb }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('../actions', () => ({
  addCurriculumAssignment: h.addCurriculumAssignment, removeCurriculumAssignment: h.removeCurriculumAssignment,
  setAssignmentCadence: h.setAssignmentCadence, clearAssignmentCadence: h.clearAssignmentCadence,
  setModuleCadence: h.setModuleCadence, clearModuleCadence: h.clearModuleCadence,
  bulkSetCadence: h.bulkSetCadence, previewCadenceImpact: h.previewCadenceImpact, previewCadenceClear: h.previewCadenceClear,
}))
// The real picker queries Supabase; a button that picks detachment d9 is enough here.
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange?: (d: { id: string } | null) => void }) => (
    <button onClick={() => onChange?.({ id: 'd9' })}>Pick detachment</button>
  ),
}))

import { CurriculumAssignmentPanel } from '../CurriculumAssignmentPanel'

const RAW = 'network-drop-xyz'
const SAVE_MSG = 'Save failed — check your connection and try again. The change may already be saved.'
const PREVIEW_MSG = 'Preview failed — check your connection and try again.'

const view: CurriculumAssignmentsView = {
  clients: [{
    id: 'cl1', name: 'Acme',
    cadence: { mode: 'interval', value: 6, unit: 'months' },
    moduleOverrides: [{ moduleId: 'm1', moduleTitle: 'Fire safety', mode: 'interval', value: 3, unit: 'months' }],
  }],
  detachments: [{ id: 'd1', name: 'Det One', cadence: null, moduleOverrides: [] }],
  positions: [{ position: 'Supervisor', count: 3 }],
  modules: [{ id: 'm1', title: 'Fire safety' }, { id: 'm2', title: 'First aid' }],
  reachCount: 5, hasPublishedRequiredModule: true,
}

const renderPanel = (shownToAll = false) => render(
  <RefreshGate><CurriculumAssignmentPanel curriculumId="c1" view={view} clients={[{ id: 'cl2', name: 'Beta' }]} shownToAll={shownToAll} /></RefreshGate>,
)
const removeAcme = async () => { click('Remove Acme'); fireEvent.click(await dialogBtn('Remove target')) }

// Every write control is `disabled={pending}` → "Remove Acme" re-enabling means the
// transition (and so the handler's `finally`) has finished.
const settled = () => waitFor(() => expect(screen.getByRole('button', { name: 'Remove Acme' })).toBeEnabled())
const msg = (t: string | RegExp) => waitFor(() => expect(screen.getByText(t)).toBeTruthy())
const rawAbsent = () => expect(screen.queryByText(new RegExp(RAW))).toBeNull()
const crumb = (label: string) => expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', `training:${label}`)
const click = (name: string | RegExp, i = 0) => fireEvent.click(screen.getAllByRole('button', { name })[i])

type Case = {
  name: string
  fn: ReturnType<typeof vi.fn>
  args: unknown
  label: string
  mayHaveWritten?: boolean
  /** `fn`: the preview read, when it is not the one for setting a refresher. */
  preview?: { args: unknown; confirm: string; fn?: ReturnType<typeof vi.fn> }
  drive: () => void
  /** A write that waits behind a confirm box without a preview: the box's button. */
  confirm?: string
}

const previewImpact = { ok: true, data: { affectedGuards: 2, dueNow: 1, overdueNow: 0 } }
// The setting the clear preview judged: the clear must be sent with it, so one saved since is not deleted.
const previewed = { mode: 'never', value: null, unit: null }

const cases: Case[] = [
  {
    name: 'add assignment (client)', fn: h.addCurriculumAssignment, label: 'assignment',
    args: { curriculumId: 'c1', clientId: 'cl2' },
    drive: () => {
      // The client field is a type-to-search picker: open, type, pick, then Add.
      const trigger = screen.getByRole('button', { name: 'Add a client' })
      fireEvent.click(trigger)
      fireEvent.change(screen.getByRole('combobox', { name: 'Search Add a client' }), { target: { value: 'bet' } })
      fireEvent.click(screen.getByRole('option', { name: 'Beta' }))
      fireEvent.click(within(trigger.parentElement!.parentElement!).getByRole('button', { name: 'Add' }))
    },
  },
  {
    name: 'add assignment (detachment)', fn: h.addCurriculumAssignment, label: 'assignment',
    args: { curriculumId: 'c1', detachmentId: 'd9' },
    drive: () => click('Pick detachment'),
  },
  {
    name: 'add assignment (position)', fn: h.addCurriculumAssignment, label: 'assignment',
    args: { curriculumId: 'c1', position: 'Safety Marshal' },
    drive: () => {
      const select = screen.getByDisplayValue('Select a position…')
      fireEvent.change(select, { target: { value: 'Safety Marshal' } })
      fireEvent.click(within(select.parentElement!).getByRole('button', { name: 'Add' }))
    },
  },
  {
    name: 'remove assignment', fn: h.removeCurriculumAssignment, label: 'assignment',
    args: { curriculumId: 'c1', clientId: 'cl1' },
    drive: () => click('Remove Acme'), confirm: 'Remove target',
  },
  {
    name: 'set assignment cadence', fn: h.setAssignmentCadence, label: 'assignment',
    args: { curriculumId: 'c1', clientId: 'cl1', mode: 'interval', value: 6, unit: 'months' },
    preview: { args: { curriculumId: 'c1', clientId: 'cl1', mode: 'interval', value: 6, unit: 'months', moduleId: null }, confirm: 'Apply every 6 months' },
    drive: () => click('Save', 0),
  },
  {
    name: 'clear assignment cadence', fn: h.clearAssignmentCadence, label: 'assignment',
    args: { curriculumId: 'c1', clientId: 'cl1', expected: previewed }, mayHaveWritten: true,
    preview: { args: { curriculumId: 'c1', clientId: 'cl1' }, confirm: 'Clear setting', fn: h.previewCadenceClear },
    drive: () => click('Clear'),
  },
  {
    name: 'set module cadence', fn: h.setModuleCadence, label: 'assignment',
    args: { curriculumId: 'c1', moduleId: 'm2', clientId: 'cl1', mode: 'never' },
    preview: { args: { curriculumId: 'c1', clientId: 'cl1', moduleId: 'm2', mode: 'never' }, confirm: 'Stop requiring re-certification' },
    drive: () => {
      click('+ per-module refresher', 0)
      fireEvent.change(screen.getByLabelText('Module'), { target: { value: 'm2' } })
      fireEvent.change(screen.getByLabelText('Module refresher mode'), { target: { value: 'never' } })
      fireEvent.click(within(screen.getByLabelText('Module').parentElement!).getByRole('button', { name: 'Add' }))
    },
  },
  {
    name: 'clear module cadence', fn: h.clearModuleCadence, label: 'assignment',
    args: { curriculumId: 'c1', moduleId: 'm1', clientId: 'cl1', expected: previewed }, mayHaveWritten: true,
    preview: { args: { curriculumId: 'c1', moduleId: 'm1', clientId: 'cl1' }, confirm: 'Remove setting', fn: h.previewCadenceClear },
    drive: () => click('Remove'),
  },
  {
    name: 'bulk cadence', fn: h.bulkSetCadence, label: 'bulk-cadence', mayHaveWritten: true,
    args: {
      curriculumId: 'c1', moduleId: null, targets: [{ clientId: 'cl1' }, { detachmentId: 'd1' }],
      mode: 'interval', value: 3, unit: 'months',
    },
    preview: { args: { curriculumId: 'c1', clientId: 'cl1', mode: 'interval', value: 3, unit: 'months', moduleId: null }, confirm: 'Apply every 3 months' },
    drive: () => {
      click(/Set one refresher on all 2 targets/)
      fireEvent.change(screen.getByLabelText('Bulk refresher every'), { target: { value: '3' } })
      click('Apply to all')
    },
  },
]

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.clearAllMocks()
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
  h.previewCadenceImpact.mockResolvedValue(previewImpact)
  h.previewCadenceClear.mockResolvedValue({ ok: true, data: { ...previewImpact.data, resumes: [], expected: previewed } })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

const previewFn = (c: Case) => c.preview!.fn ?? h.previewCadenceImpact

// Drives a case through its preview or confirm box (if any) up to and including the confirm click.
async function run(c: Case) {
  c.drive()
  if (c.confirm) fireEvent.click(await dialogBtn(c.confirm))
  if (c.preview) {
    await waitFor(() => expect(previewFn(c)).toHaveBeenCalledWith(c.preview!.args))
    // The confirm shows while the preview transition is still pending (button disabled):
    // clicking before it re-enables is a no-op, so wait for it.
    await dialog()
    await waitFor(async () => expect(await dialogBtn(c.preview!.confirm)).toBeEnabled())
    // A write that runs before the admin confirms has already changed the guards' due dates.
    expect(c.fn).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn(c.preview.confirm))
  }
  await waitFor(() => expect(c.fn).toHaveBeenCalledWith(c.args))
  expect(c.fn).toHaveBeenCalledTimes(1)
}

describe.each(cases)('$name', (c) => {
  it(`ok → refresh ×1${c.preview ? ' (after the preview confirm)' : ''}`, async () => {
    c.fn.mockResolvedValue({ ok: true, data: { count: 2 } })
    renderPanel(); await run(c); await settled()
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.breadcrumb).not.toHaveBeenCalled()
  })

  it(`returned failure → error shown, refresh ×${c.mayHaveWritten ? 1 : 0}`, async () => {
    c.fn.mockResolvedValue({ ok: false, error: 'Not allowed' })
    renderPanel(); await run(c)
    await msg('Not allowed'); await settled()
    expect(h.refresh).toHaveBeenCalledTimes(c.mayHaveWritten ? 1 : 0)
    expect(h.breadcrumb).not.toHaveBeenCalled()
  })

  it('rejects → message, breadcrumb, refresh ×1', async () => {
    c.fn.mockRejectedValue(new Error(RAW))
    renderPanel(); await run(c)
    await msg(SAVE_MSG); await settled()
    rawAbsent(); crumb(c.label)
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  // A second write while the refreshed assignments are in flight would act on stale rows: every control stays disabled until they land, which
  // holds only when the refresh runs inside the panel's transition (ok and rejected both repaint).
  it.each(['ok', 'rejects'])('%s → the controls stay locked until the refreshed rows land', async (kind) => {
    if (kind === 'ok') c.fn.mockResolvedValue({ ok: true, data: { count: 2 } })
    else c.fn.mockRejectedValue(new Error(RAW))
    const gate = holdNextRefresh(h.refresh)
    renderPanel(); await run(c); await gate.started()
    expect(screen.getByRole('button', { name: 'Remove Acme', hidden: true })).toBeDisabled()
    await gate.release(); await settled()
  })
})

describe.each(cases.filter((c) => c.preview))('$name — preview', (c) => {
  it('preview returns {ok:false} → error shown, write never called, refresh ×0', async () => {
    previewFn(c).mockResolvedValue({ ok: false, error: 'Too many targets' })
    renderPanel(); c.drive()
    await waitFor(() => expect(previewFn(c)).toHaveBeenCalledWith(c.preview!.args))
    await msg('Too many targets'); await settled()
    expect(c.fn).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: c.preview!.confirm })).toBeNull()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(h.breadcrumb).not.toHaveBeenCalled()
  })

  it('preview rejects → message, breadcrumb, write never called, refresh ×0', async () => {
    previewFn(c).mockRejectedValue(new Error(RAW))
    renderPanel(); c.drive()
    await waitFor(() => expect(previewFn(c)).toHaveBeenCalledWith(c.preview!.args))
    await msg(PREVIEW_MSG); await settled()
    rawAbsent(); crumb('preview-cadence')
    expect(c.fn).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: c.preview!.confirm })).toBeNull()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('Cancel on the confirm → write never called, refresh ×0', async () => {
    renderPanel(); c.drive()
    await dialogBtn(c.preview!.confirm)
    // Cancel is off until the preview transition ends.
    await waitFor(async () => expect(await dialogBtn('Cancel')).toBeEnabled())
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('button', { name: c.preview!.confirm })).toBeNull())
    await settled()
    expect(c.fn).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
  })
})

// Recovery refreshes go through useSafeRefresh: with the server unreachable a rejected write must not refresh (Next 16.4.3 would
// hard-reload the page and drop the typed cadence); it shows the connection toast and keeps the failure text.
describe('recovery refresh with the server unreachable', () => {
  const connectionToast = (text: string) =>
    waitFor(() => expect(toast.error).toHaveBeenCalledWith(text, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))

  it('a rejected write: no refresh, the unsaved-edits toast, the failure text stays', async () => {
    ping.setReachable(false)
    h.removeCurriculumAssignment.mockRejectedValue(new Error(RAW))
    renderPanel(); await removeAcme()
    await msg(SAVE_MSG); await settled()
    await connectionToast(UNSAVED_EDITS_TOAST_TEXT)
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(screen.getByText(SAVE_MSG)).toBeTruthy()
  })

  it('a returned failure after an unreachable rejection still re-reads (the earlier write may have landed)', async () => {
    ping.setReachable(false)
    h.removeCurriculumAssignment.mockRejectedValueOnce(new Error(RAW))
    renderPanel(); await removeAcme()
    await msg(SAVE_MSG); await settled()
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    h.removeCurriculumAssignment.mockResolvedValueOnce({ ok: false, error: 'Not allowed' })
    await removeAcme()
    await msg('Not allowed'); await settled()
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('a cadence preview that comes back after an unreachable rejection re-reads once (the preview itself writes nothing)', async () => {
    ping.setReachable(false)
    h.removeCurriculumAssignment.mockRejectedValueOnce(new Error(RAW))
    renderPanel(); await removeAcme()
    await msg(SAVE_MSG); await settled()
    ping.setReachable(true)
    h.previewCadenceImpact.mockResolvedValue({ ok: false, error: 'Too many targets' })
    click('Save', 0)
    await msg('Too many targets'); await settled()
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })
})

describe('confirm boxes', () => {
  // A stray tap on the X removed a target.
  it.each(['Remove Acme', 'Remove Det One', 'Remove Supervisor'])('%s → Cancel calls no action', async (name) => {
    renderPanel(); click(name)
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(h.removeCurriculumAssignment).not.toHaveBeenCalled()
  })

  // The box would claim the track leaves My training when "shown to all" keeps it there, or the reverse.
  it.each([
    [false, 'leaves their My training unless another target covers them'],
    [true, 'It stays in their My training, because the track is shown to all guards'],
  ])('shownToAll=%s: the remove box says what happens to My training', async (shownToAll, words) => {
    renderPanel(shownToAll); click('Remove Acme')
    expect(await dialog()).toHaveTextContent(words)
  })

  // The admin agrees to a clear on these words: a wrong rule or count hides that finished modules become overdue.
  it.each([
    ['Clear', 'Clear this refresher setting?', 'After this, these modules change to:2 modules: every 12 months (from the client\'s setting)1 module: no refresher'],
    ['Remove', 'Remove this module\'s refresher setting?', 'After this, this module\'s refresher is: every 12 months (from the client\'s setting).'],
  ])('%s asks first and says which rule resumes and who it affects', async (button, title, rule) => {
    h.previewCadenceClear.mockResolvedValue({ ok: true, data: {
      affectedGuards: 3, overdueNow: 1, dueNow: 2,
      resumes: [{ value: 12, unit: 'months', source: 'client', modules: 2 }, { value: null, unit: null, source: 'module', modules: 1 }],
    } })
    renderPanel(); click(button)
    const box = await dialog()
    expect(box).toHaveTextContent(title)
    expect(box).toHaveTextContent(rule)
    expect(box).toHaveTextContent('This affects 3 guards — 1 becomes overdue immediately, 2 become due soon.')
  })

  it('a clear that changes nobody says so', async () => {
    h.previewCadenceClear.mockResolvedValue({ ok: true, data: { affectedGuards: 0, overdueNow: 0, dueNow: 0, resumes: [] } })
    renderPanel(); click('Clear')
    expect(await dialog()).toHaveTextContent('No module\'s refresher changes.No guard\'s due date changes.')
  })

  // The bulk numbers come from the first target alone and read as the total for all of them.
  it('the bulk box names the one target its numbers come from', async () => {
    renderPanel()
    click(/Set one refresher on all 2 targets/)
    fireEvent.change(screen.getByLabelText('Bulk refresher every'), { target: { value: '3' } })
    click('Apply to all')
    expect(await dialog()).toHaveTextContent('Checked on Acme only')
  })
})

describe('a refresher number that cannot be saved', () => {
  // Save did nothing and said nothing, so the admin believed the refresher was set.
  it.each(['', '0', '1.5'])('"%s" is said beside the field and nothing is checked or saved', async (typed) => {
    renderPanel()
    fireEvent.change(screen.getAllByLabelText('Refresher every')[0], { target: { value: typed } })
    click('Save', 0)
    expect(screen.getByText('Enter a whole number of 1 or more')).toBeTruthy()
    expect(h.previewCadenceImpact).not.toHaveBeenCalled()
    expect(h.setAssignmentCadence).not.toHaveBeenCalled()
  })
})
