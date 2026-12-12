import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const nudgeDisciplineCases = vi.fn()
const nudgeAllStalledCases = vi.fn()
vi.mock('../nudge-actions', () => ({
  nudgeDisciplineCases: (...a: unknown[]) => nudgeDisciplineCases(...a),
  nudgeAllStalledCases: (...a: unknown[]) => nudgeAllStalledCases(...a),
}))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/discipline-cases',
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
// The workbench's heavy children are not under test: the table is reduced to one checkbox per row
// (wired to the REAL selection state CaseExplorer owns), the rest render nothing.
vi.mock('../CaseTables', () => ({
  DeviationTable: ({ rows, selection }: { rows: { kind: string; id: string; guardName: string }[]; selection: { selected: Set<string>; onToggle: (k: string) => void } }) => (
    <ul>
      {rows.map((r) => (
        <li key={`${r.kind}-${r.id}`}>
          <input
            type="checkbox"
            aria-label={`Select ${r.guardName}`}
            checked={selection.selected.has(`${r.kind}-${r.id}`)}
            onChange={() => selection.onToggle(`${r.kind}-${r.id}`)}
          />
        </li>
      ))}
    </ul>
  ),
  RbtdTable: () => null,
}))
vi.mock('../CaseDrawer', () => ({ CaseDrawer: () => null }))
vi.mock('../CaseActionSlot', () => ({ DrawerActionSlot: () => null, RowKebab: () => null }))
vi.mock('../MonthlyCasesChart', () => ({ MonthlyCasesChart: () => null }))
vi.mock('../TopLists', () => ({ TopLists: () => null }))
vi.mock('../BulkRecordActionDialog', () => ({ BulkRecordActionDialog: () => null }))

window.matchMedia ??= ((query: string) => ({
  matches: false, media: query, onchange: null,
  addListener: vi.fn(), removeListener: vi.fn(),
  addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
})) as unknown as typeof window.matchMedia

import { CaseExplorer } from '../CaseExplorer'
import { NUDGE_OVER_CAP_REASON } from '../lib/nudge-cap'

const row = (id: string, guardName: string, over: Record<string, unknown> = {}) => ({
  kind: 'ias', id, iasId: id, blotterCaseNo: null, guardId: `g-${id}`, guardName, guardCode: null, guardContactNumber: null,
  detachmentId: 'd1', detachmentName: 'Branch One', deviation: 'late', source: 'manual',
  filedAt: '2026-09-01T00:00:00Z', actionTaken: null, voidedAt: null, voidReason: null,
  incidentWho: null, incidentWhat: null, incidentWhere: null, incidentWhen: null, incidentWhy: null, timeObserved: null,
  offense: null, demeritsOffense: null, demeritsTotal6mo: null, commanderSignedAt: null, disciplineOfficerSignedAt: null,
  guardSignedAt: null, sourceType: null, sourceId: null, deviationCategory: null, deviationReason: null, flaggedByName: null,
  filedById: null, filedByName: null, guardExplanationUrl: null, ...over,
})
// i1 + i2 are stalled and unactioned (eligible to nudge); i3 is already actioned.
const deviationRows = [row('i1', 'Alice'), row('i2', 'Bob'), row('i3', 'Cara', { actionTaken: 'warning' })]

function renderExplorer() {
  return render(
    <CaseExplorer
      today="2026-10-07" deviationRows={deviationRows as never} rbtdRows={[]} monthly={[]}
      topDetachments={[]} topSupervisors={[]} userId="u1" canEdit
    />,
  )
}
const select = (...names: string[]) => names.forEach((n) => fireEvent.click(screen.getByRole('checkbox', { name: `Select ${n}` })))
const nudgeSelectedBtn = () => screen.getByRole('button', { name: 'Nudge selected' })
const nudgeAllBtn = () => screen.getByRole('button', { name: /Nudge all stalled/ })
const OVER_CAP = { iasId: 'i9', reason: NUDGE_OVER_CAP_REASON }
const SKIP_NOTE = '(not stalled / on cooldown / already actioned)'

beforeEach(() => {
  window.confirm = vi.fn(() => true)
  window.alert = vi.fn()
  nudgeDisciplineCases.mockResolvedValue({ ok: true, nudged: ['i1', 'i2'], skipped: [] })
  nudgeAllStalledCases.mockResolvedValue({ ok: true, nudged: ['i1', 'i2'], skipped: [] })
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('CaseExplorer nudge selected confirmation', () => {
  const open = async (...names: string[]) => { renderExplorer(); select(...names); fireEvent.click(nudgeSelectedBtn()); await dialog() }

  it('opens an in-app alertdialog with the selected count, never window.confirm, and does nothing yet', async () => {
    await open('Alice', 'Bob')
    const dlg = screen.getByRole('alertdialog')
    expect(dlg).toHaveTextContent('Nudge the discipline team about 2 selected cases?')
    expect(dlg).toHaveTextContent('Cases that are not stalled, are on cooldown or are already actioned are skipped.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(nudgeDisciplineCases).not.toHaveBeenCalled()
  })

  it('uses the singular for one selected case', async () => {
    await open('Alice')
    expect(await dialog()).toHaveTextContent('Nudge the discipline team about 1 selected case?')
  })

  it('Cancel runs nothing and keeps the selection', async () => {
    await open('Alice', 'Bob')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(nudgeDisciplineCases).not.toHaveBeenCalled()
    expect(screen.getByRole('status')).toHaveTextContent('2 selected')
  })

  it('Confirm nudges exactly the ids selected when the dialog opened, toasts and clears the selection', async () => {
    await open('Alice', 'Bob')
    // the selection changes behind the open dialog (programmatically — the modal blocks real clicks)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Bob', hidden: true }))
    expect(await dialog()).toHaveTextContent('about 2 selected cases?')
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Nudged 2 cases'))
    expect(nudgeDisciplineCases).toHaveBeenCalledTimes(1)
    expect(nudgeDisciplineCases).toHaveBeenCalledWith({ iasIds: ['i1', 'i2'] })
    expect(window.alert).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    nudgeDisciplineCases.mockReturnValue(slow.promise)
    await open('Alice', 'Bob')
    fireEvent.click(await dialogBtn('Nudge'))
    const pending = await dialogBtn('Nudging…')
    expect(pending).toBeDisabled()
    expect(within(await dialog()).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(pending)
    expect(nudgeDisciplineCases).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve({ ok: true, nudged: ['i1', 'i2'], skipped: [] })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Nudged 2 cases'))
  })

  it('a partial result warns with both counts and still clears the selection', async () => {
    nudgeDisciplineCases.mockResolvedValue({ ok: true, nudged: ['i1'], skipped: [{ iasId: 'i2', reason: 'cooldown' }] })
    await open('Alice', 'Bob')
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(`Nudged 1 case — 1 skipped ${SKIP_NOTE}`))
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  })

  it('ids the server cut at the cap are named as not sent, never folded into a success', async () => {
    nudgeDisciplineCases.mockResolvedValue({ ok: true, nudged: ['i1', 'i2'], skipped: [OVER_CAP] })
    await open('Alice', 'Bob')
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('Nudged 2 cases — 1 not sent (at most 200 cases are nudged at a time)'))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('cap cuts and ordinary skips are worded separately in one toast', async () => {
    nudgeDisciplineCases.mockResolvedValue({ ok: true, nudged: [], skipped: [OVER_CAP, { iasId: 'i1', reason: 'cooldown' }] })
    await open('Alice', 'Bob')
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(`No cases were nudged — 1 skipped ${SKIP_NOTE}; 1 not sent (at most 200 cases are nudged at a time)`))
  })

  it('nothing nudged is an info toast, not a success', async () => {
    nudgeDisciplineCases.mockResolvedValue({ ok: true, nudged: [], skipped: [{ iasId: 'i1', reason: 'cooldown' }, { iasId: 'i2', reason: 'cooldown' }] })
    await open('Alice', 'Bob')
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(`No cases were nudged — 2 skipped ${SKIP_NOTE}`))
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it('a returned { ok: false } toasts the error (no native alert), closes, keeps the selection, and a retry works', async () => {
    nudgeDisciplineCases.mockResolvedValueOnce({ ok: false, error: 'Nudges are disabled' })
    await open('Alice', 'Bob')
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Nudges are disabled'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(window.alert).not.toHaveBeenCalled()
    expect(screen.getByRole('status')).toHaveTextContent('2 selected')
    await clickWhenEnabled(nudgeSelectedBtn)
    await clickWhenEnabled(confirmBtn('Nudge'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Nudged 2 cases'))
    expect(nudgeDisciplineCases).toHaveBeenCalledTimes(2)
  })

  it('a rejected call toasts fixed wording (never the exception text), closes, keeps the selection, and a retry works', async () => {
    nudgeDisciplineCases.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    await open('Alice', 'Bob')
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Nudge failed — check your connection and try again.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action') // rule S: never the exception's own text
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByRole('status')).toHaveTextContent('2 selected')
    await clickWhenEnabled(nudgeSelectedBtn)
    await clickWhenEnabled(confirmBtn('Nudge'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Nudged 2 cases'))
  })

  it('a rejection with no message gets the same fixed wording', async () => {
    nudgeDisciplineCases.mockRejectedValueOnce('boom')
    await open('Alice', 'Bob')
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Nudge failed — check your connection and try again.'))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast', async () => {
    nudgeDisciplineCases.mockRejectedValueOnce(nextRedirect())
    await open('Alice', 'Bob')
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(nudgeDisciplineCases).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })
})

describe('CaseExplorer nudge all stalled confirmation', () => {
  const open = async () => { renderExplorer(); fireEvent.click(nudgeAllBtn()); await dialog() }

  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    await open()
    const dlg = screen.getByRole('alertdialog')
    expect(dlg).toHaveTextContent('Nudge the discipline team about all currently-stalled cases?')
    expect(dlg).toHaveTextContent('This includes any stalled case outside the current month window.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(nudgeAllStalledCases).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    await open()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(nudgeAllStalledCases).not.toHaveBeenCalled()
    expect(nudgeAllBtn()).toBeEnabled()
  })

  it('Confirm nudges once and toasts the completed count (no native alert)', async () => {
    await open()
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Nudged 2 cases'))
    expect(nudgeAllStalledCases).toHaveBeenCalledTimes(1)
    expect(window.alert).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    nudgeAllStalledCases.mockReturnValue(slow.promise)
    await open()
    fireEvent.click(await dialogBtn('Nudge'))
    const pending = await dialogBtn('Nudging…')
    expect(pending).toBeDisabled()
    expect(within(await dialog()).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(pending)
    expect(nudgeAllStalledCases).toHaveBeenCalledTimes(1)
    slow.resolve({ ok: true, nudged: ['i1'], skipped: [] })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Nudged 1 case'))
  })

  it('stalled cases the server cut at the cap are named as not sent', async () => {
    nudgeAllStalledCases.mockResolvedValue({ ok: true, nudged: ['i1', 'i2'], skipped: [OVER_CAP, { ...OVER_CAP, iasId: 'i8' }] })
    await open()
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('Nudged 2 cases — 2 not sent (at most 200 cases are nudged at a time)'))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('a partial result warns with both counts', async () => {
    nudgeAllStalledCases.mockResolvedValue({ ok: true, nudged: ['i1', 'i2'], skipped: [{ iasId: 'i9', reason: 'cooldown' }] })
    await open()
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(`Nudged 2 cases — 1 skipped ${SKIP_NOTE}`))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('nothing nudged is an info toast, not a success', async () => {
    nudgeAllStalledCases.mockResolvedValue({ ok: true, nudged: [], skipped: [] })
    await open()
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('No cases were nudged'))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('a returned { ok: false } toasts the error (no native alert), closes, and a retry works', async () => {
    nudgeAllStalledCases.mockResolvedValueOnce({ ok: false, error: 'Nudges are disabled' })
    await open()
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Nudges are disabled'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(window.alert).not.toHaveBeenCalled()
    await clickWhenEnabled(nudgeAllBtn)
    await clickWhenEnabled(confirmBtn('Nudge'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Nudged 2 cases'))
  })

  it('a rejected call toasts fixed wording (never the exception text), closes, and a retry works', async () => {
    nudgeAllStalledCases.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    await open()
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Nudge failed — check your connection and try again.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action') // rule S: never the exception's own text
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(nudgeAllBtn)
    await clickWhenEnabled(confirmBtn('Nudge'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Nudged 2 cases'))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast', async () => {
    nudgeAllStalledCases.mockRejectedValueOnce(nextRedirect())
    await open()
    fireEvent.click(await dialogBtn('Nudge'))
    await waitFor(() => expect(nudgeAllStalledCases).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })
})
