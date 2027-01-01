import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn, dialog } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const deleteRosterDraft = vi.fn()
const buildRoster = vi.fn()
const listDrafts = vi.fn()
const getDraft = vi.fn()
vi.mock('../actions', () => ({
  buildRoster: (...a: unknown[]) => buildRoster(...a),
  saveRosterDraft: vi.fn(),
  getDraft: (...a: unknown[]) => getDraft(...a),
  deleteRosterDraft: (...a: unknown[]) => deleteRosterDraft(...a),
  listDrafts: (...a: unknown[]) => listDrafts(...a),
}))
vi.mock('../RosterMap.dynamic', () => ({ RosterMapDynamic: () => null }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const DELETE_REJECTED = 'Delete failed — check your connection and try again. It may already be deleted.'

import { RosterBuilderClient } from '../RosterBuilderClient'

const PLAN = {
  target: {
    detachmentId: 'det-1', name: 'Mall Detachment', clientName: null, city: null, address: null,
    lat: null, lng: null, criteria: {}, hasCriteria: true, need: { need: 0, regularGap: 0, relieverGap: 0, source: 'none' },
  },
  slots: { total: 0, regulars: 0, relievers: 0, buffer: 0 },
  available: [], transfers: [], transferMode: 'surplus',
}
const draft = (id: string, name: string) => ({ id, name, transfer_mode: 'surplus', updated_at: '2026-10-01T00:00:00Z' })
const D1 = draft('d1', 'Alpha draft')
const D2 = draft('d2', 'Bravo draft')

const renderBuilder = () =>
  render(<RosterBuilderClient initialPlan={PLAN as never} detachmentId="det-1" initialDrafts={[D1, D2]} canEdit />)
const deleteBtn = (name: string) => screen.getByRole('button', { name: `Delete draft ${name}` })

beforeEach(() => {
  deleteRosterDraft.mockResolvedValue({ ok: true })
  listDrafts.mockResolvedValue([D1])
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('RosterBuilderClient delete-draft confirmation', () => {
  it('opens an in-app alertdialog naming the draft, never window.confirm, and does nothing yet', async () => {
    renderBuilder()
    fireEvent.click(deleteBtn('Bravo draft'))
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete draft "Bravo draft"?')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteRosterDraft).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    renderBuilder()
    fireEvent.click(deleteBtn('Bravo draft'))
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteRosterDraft).not.toHaveBeenCalled()
    expect(listDrafts).not.toHaveBeenCalled()
  })

  it('Confirm deletes the clicked draft (not the other), refreshes the list and toasts', async () => {
    renderBuilder()
    fireEvent.click(deleteBtn('Bravo draft'))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Draft deleted'))
    expect(deleteRosterDraft).toHaveBeenCalledTimes(1)
    expect(deleteRosterDraft).toHaveBeenCalledWith('d2')
    expect(listDrafts).toHaveBeenCalledWith('det-1')
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete draft Bravo draft' })).toBeNull())
    expect(screen.getByRole('button', { name: 'Delete draft Alpha draft' })).toBeInTheDocument()
  })

  it('keeps the draft name in the dialog while a slow server runs (pending, disabled, no second call)', async () => {
    const slow = deferred<{ ok: true }>()
    deleteRosterDraft.mockReturnValue(slow.promise)
    renderBuilder()
    fireEvent.click(deleteBtn('Bravo draft'))
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(await dialog()).toHaveTextContent('Delete draft "Bravo draft"?')
    fireEvent.click(pending)
    expect(deleteRosterDraft).toHaveBeenCalledTimes(1)
    slow.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Draft deleted'))
  })

  it('a list-refresh failure after a successful delete is swallowed: still success', async () => {
    listDrafts.mockRejectedValueOnce(new Error('list down'))
    renderBuilder()
    fireEvent.click(deleteBtn('Bravo draft'))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Draft deleted'))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('a returned { error } toasts it, keeps it inline, closes, no success, and a retry works', async () => {
    deleteRosterDraft.mockResolvedValueOnce({ error: 'You do not have permission to edit roster drafts.' })
    renderBuilder()
    fireEvent.click(deleteBtn('Bravo draft'))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('You do not have permission to edit roster drafts.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('You do not have permission to edit roster drafts.')).toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalled()
    expect(listDrafts).not.toHaveBeenCalled()
    await clickWhenEnabled(() => deleteBtn('Bravo draft'))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Draft deleted'))
    // the failed attempt's inline error must not outlive the successful retry
    expect(screen.queryByText('You do not have permission to edit roster drafts.')).toBeNull()
  })

  it('a rejected call toasts the fixed sentence (never the caught text), records it, re-reads the list once, closes, and a retry works', async () => {
    deleteRosterDraft.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    listDrafts.mockResolvedValueOnce([D1, D2]) // the delete did not land
    renderBuilder()
    fireEvent.click(deleteBtn('Bravo draft'))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Failed to find Server Action'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'roster-builder:delete-draft')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(listDrafts).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(() => deleteBtn('Bravo draft'))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Draft deleted'))
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    deleteRosterDraft.mockRejectedValueOnce('boom')
    renderBuilder()
    fireEvent.click(deleteBtn('Bravo draft'))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
  })

  // Recovery: `drafts` is a local copy (useState(initialDrafts)); a REJECTED delete removes nothing locally and
  // re-reads the list ONCE. Three outcomes, each asserting the DISPLAYED drafts.
  const rejectDelete = async () => {
    deleteRosterDraft.mockRejectedValueOnce(new Error('network'))
    renderBuilder()
    fireEvent.click(deleteBtn('Bravo draft'))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  }

  it('recovery 1 — committed but rejected: the re-read lacks the draft, so it disappears', async () => {
    listDrafts.mockResolvedValueOnce([D1])
    await rejectDelete()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete draft Bravo draft' })).toBeNull())
    expect(screen.getByRole('button', { name: 'Delete draft Alpha draft' })).toBeInTheDocument()
    expect(listDrafts).toHaveBeenCalledTimes(1)
  })

  it('recovery 2 — NOT committed: the re-read still has the draft, so it stays', async () => {
    listDrafts.mockResolvedValueOnce([D1, D2])
    await rejectDelete()
    await waitFor(() => expect(listDrafts).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Delete draft Bravo draft' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete draft Alpha draft' })).toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('recovery 3 — the re-read fails: the last confirmed list stays, with the may-already-be-deleted sentence', async () => {
    listDrafts.mockRejectedValueOnce(new Error('network'))
    await rejectDelete()
    await waitFor(() => expect(listDrafts).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Delete draft Bravo draft' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete draft Alpha draft' })).toBeInTheDocument()
    expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no list refresh', async () => {
    deleteRosterDraft.mockRejectedValueOnce(nextRedirect())
    renderBuilder()
    fireEvent.click(deleteBtn('Bravo draft'))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteRosterDraft).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(listDrafts).not.toHaveBeenCalled()
  })
})

describe('RosterBuilderClient transfer-mode switch', () => {
  // Catches: a refused rebuild leaving the switch on the new mode over the old list (Save draft would store that mode).
  it('a refused rebuild puts the switch back and shows the sentence', async () => {
    const sentence = "Couldn't load the roster \u2014 reload and try again."
    buildRoster.mockResolvedValueOnce({ error: sentence })
    renderBuilder()
    // The toolbar renders twice (phone and side-rail layouts); both follow the same state.
    const radio = (name: string) => screen.getAllByRole('radio', { name })[0]
    fireEvent.click(radio('Any on-duty transfers'))
    expect((await screen.findAllByText(sentence))[0]).toHaveAttribute('role', 'alert')
    expect(buildRoster).toHaveBeenCalledWith('det-1', 'any')
    expect(radio('Surplus-only transfers')).toBeChecked()
    expect(radio('Any on-duty transfers')).not.toBeChecked()
  })
})

describe('RosterBuilderClient draft load', () => {
  // Catches: a rejected load (network drop, deploy) replacing the page with the error screen, or leaving the
  // switch on the draft's mode over the old list.
  it('a rejected load shows the fixed sentence and keeps the earlier list, mode and selection', async () => {
    getDraft.mockResolvedValueOnce({ ok: true, data: { ...D1, transfer_mode: 'any', candidates: [] } })
    buildRoster.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    const guard = {
      guardId: 'g-1', fullName: 'Test Guard', guardCode: null, status: 'reserve', group: 'available',
      distanceKm: null, homeLat: null, homeLng: null, availabilityDate: null, screening: null,
      fit: { overall: 80, subscores: [] },
    }
    render(<RosterBuilderClient initialPlan={{ ...PLAN, available: [guard] } as never} detachmentId="det-1" initialDrafts={[D1]} canEdit />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Test Guard' }))
    fireEvent.click(screen.getAllByRole('button', { name: /^Alpha draft/ })[0])
    expect((await screen.findAllByText("Couldn't load the draft \u2014 reload and try again."))[0]).toBeInTheDocument()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'roster-builder:load-draft')
    expect(screen.getByRole('checkbox', { name: 'Select Test Guard' })).toBeChecked()
    expect(screen.getAllByRole('radio', { name: 'Surplus-only transfers' })[0]).toBeChecked()
  })
})
