// @vitest-environment jsdom
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import type { ClassifiedStore } from '@/lib/sa-territories/types'

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const importProposalRows = vi.hoisted(() => vi.fn())
vi.mock('./actions', () => ({ importProposalRows }))

import ImportDialog from './ImportDialog'
import { PLANET_SPORTS_TERRITORY_CLIENT } from '@/lib/sa-territories/clients'

// ---- fixtures: all synthetic -----------------------------------------------------------------------------------------
const classified = (id: string, code: string, name: string, review = false): ClassifiedStore => ({
  assignee: review ? { kind: 'needs_review' } : { kind: 'unassigned' },
  store: {
    detachmentId: id, name, storeCode: code, status: 'operational', lat: 14.1, lng: 121.1, area: 'Luzon', city: null,
    storeRegion: null, saEmployeeIds: [], needsReview: review, needsReviewReason: review ? 'Two SAs hold this store' : null,
  },
})
const STORES: ClassifiedStore[] = [
  classified('d1', 'T-1001', 'Alpha Plaza'),
  classified('d2', 'T-1002', 'Beta Mall'),
  // Two stores share one code: a row naming it can only be settled by the admin.
  classified('d3', 'T-1003', 'Gamma Central'),
  classified('d4', 'T-1003', 'Gamma Annex'),
  classified('d5', 'T-1005', 'Epsilon Square'),
  classified('d6', 'T-1006', 'Zeta Gardens', true),
]
const SAS = [
  { employeeId: 'e-ana', name: 'Ana Rivera' },
  { employeeId: 'e-ben', name: 'Ben Cruz' },
  { employeeId: 'e-cy', name: 'Cy Dela Paz' },
]

// Six data rows, CRLF line ends like a spreadsheet export.
const CSV = [
  'Store Code,Store Name,SA Name',
  'T-1001,,Ana Rivera', //  matched
  'T-1002,,"Cruz, Ben"', // matched (name order does not matter)
  'T-1003,,Cy Dela Paz', // needs attention: which of two stores
  'T-1005,,Zed Nobody', //  needs attention: SA is not in the app
  'T-9999,,Ana Rivera', //  rejected: no such store
  'T-1006,,Ben Cruz', //    rejected: the store needs review
].join('\r\n')

function pick(content: string, name = 'moves.csv') {
  const input = screen.getByLabelText('File') as HTMLInputElement
  const file = new File([content], name, { type: 'text/csv' })
  fireEvent.change(input, { target: { files: [file] } })
}
async function pickAndWait(content = CSV, name?: string) {
  pick(content, name)
  await screen.findByTestId('import-preview')
}

const onClose = vi.fn()
const onImported = vi.fn()
function renderDialog() {
  return render(
    <ImportDialog proposalId="p1" proposalName="Q1 shuffle" stores={STORES} sas={SAS} onClose={onClose} onImported={onImported} />,
  )
}
const heading = (re: RegExp) => screen.getByRole('heading', { name: re })

beforeEach(() => {
  importProposalRows.mockReset()
  refresh.mockReset(); breadcrumb.mockReset(); onClose.mockReset(); onImported.mockReset()
  toast.error.mockReset()
  stubPing()
})
afterEach(() => {
  cleanup()
  resetSafeRefresh()
})

// ---------------------------------------------------------------------------------------------------------------------
describe('preview', () => {
  it('sorts the six rows into Matched / Needs attention / Rejected, with counts and reasons', async () => {
    renderDialog()
    await pickAndWait()
    expect(heading(/^Matched \(2\)$/)).toBeTruthy()
    expect(heading(/^Needs attention \(2\)$/)).toBeTruthy()
    expect(heading(/^Rejected \(2\)$/)).toBeTruthy()
    expect(screen.getByText('6 rows in the file.')).toBeTruthy()

    const matched = screen.getByTestId('import-matched')
    expect(within(matched).getByText(/Row 2: Alpha Plaza \(T-1001\) → Ana Rivera/)).toBeTruthy()
    expect(within(matched).getByText(/Row 3: Beta Mall \(T-1002\) → Ben Cruz/)).toBeTruthy()

    const rejected = screen.getByTestId('import-rejected')
    expect(within(rejected).getByText(/Row 6: T-9999/)).toBeTruthy()
    expect(within(rejected).getByText(/No store in this client matches/)).toBeTruthy()
    expect(within(rejected).getByText(/Row 7: T-1006/)).toBeTruthy()
    expect(within(rejected).getByText(/Needs review: Two SAs hold this store/)).toBeTruthy()

    // Unresolved rows are excluded and counted; the button counts only what will be written.
    expect(screen.getByTestId('import-excluded').textContent).toBe('2 rows left unresolved and excluded.')
    expect(screen.getByRole('button', { name: 'Add 2 moves to Q1 shuffle' })).toBeTruthy()
  })

  it('confirming a medium store match moves the row to Matched', async () => {
    renderDialog()
    await pickAndWait()
    const row = screen.getAllByTestId('attention-row').find((li) => li.getAttribute('data-row') === '4') as HTMLElement
    expect(within(row).getByText(/SA: Cy Dela Paz/)).toBeTruthy()
    fireEvent.change(within(row).getByLabelText('Store for row 4'), { target: { value: 'd4' } })

    expect(heading(/^Matched \(3\)$/)).toBeTruthy()
    expect(heading(/^Needs attention \(1\)$/)).toBeTruthy()
    expect(within(screen.getByTestId('import-matched')).getByText(/Row 4: Gamma Annex \(T-1003\) → Cy Dela Paz/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add 3 moves to Q1 shuffle' })).toBeTruthy()

    // The admin can take it back.
    fireEvent.click(screen.getByRole('button', { name: 'Change row 4' }))
    expect(heading(/^Needs attention \(2\)$/)).toBeTruthy()
  })

  it('offers the suggested "New SA - <name>" label and the pickable SAs for an SA that is not in the app', async () => {
    renderDialog()
    await pickAndWait()
    const select = screen.getByLabelText('SA for row 5') as HTMLSelectElement
    expect(within(select).getByRole('option', { name: 'Use label "New SA - Zed Nobody" (not in the app yet)' })).toBeTruthy()
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(
      expect.arrayContaining(['Ana Rivera', 'Ben Cruz', 'Cy Dela Paz']),
    )
    fireEvent.change(select, { target: { value: '__label__' } })
    expect(heading(/^Matched \(3\)$/)).toBeTruthy()
    expect(within(screen.getByTestId('import-matched')).getByText(/Epsilon Square.*New SA - Zed Nobody \(not in the app yet\)/)).toBeTruthy()
  })

  it('refuses an unsupported file type and a file without the needed columns, with fixed text', async () => {
    renderDialog()
    pick('whatever', 'notes.txt')
    expect((await screen.findByTestId('import-read-error')).textContent).toBe('Choose a .csv or .xlsx file.')
    pick('Colour,Size\r\nred,3', 'moves.csv')
    await waitFor(() => expect(screen.getByTestId('import-read-error').textContent).toMatch(/SA name column/))
    expect(screen.queryByTestId('import-preview')).toBeNull()
  })

  it('Planet Sports (no store codes): asks for a store name column and refuses a code-only sheet up front', async () => {
    render(
      <ImportDialog proposalId="p1" proposalName="Q1 shuffle" stores={STORES} sas={SAS} onClose={onClose} onImported={onImported} client={PLANET_SPORTS_TERRITORY_CLIENT} />,
    )
    expect(screen.getByText(/with a store name column and an SA name column/)).toBeTruthy()
    pick('Store Code,SA Name\r\nT-1001,Ana Rivera', 'moves.csv')
    await waitFor(() => expect(screen.getByTestId('import-read-error').textContent).toBe('Could not find a store name column (try "Store Name").'))
    expect(screen.queryByTestId('import-preview')).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('commit', () => {
  async function settleAll() {
    renderDialog()
    await pickAndWait()
    fireEvent.change(screen.getByLabelText('Store for row 4'), { target: { value: 'd4' } })
    fireEvent.change(screen.getByLabelText('SA for row 5'), { target: { value: 'e-ben' } })
  }

  it('makes ONE importProposalRows call with the built payload and revalidate:false, then reports the result', async () => {
    const rows = [{ detachmentId: 'd1', proposedEmployeeId: 'e-ana', proposedSaLabel: null, baseEmployeeIds: [] }]
    importProposalRows.mockResolvedValue({ ok: true, data: { proposalId: 'p1', upserted: 4, rows } })
    await settleAll()
    expect(screen.getByRole('button', { name: 'Add 4 moves to Q1 shuffle' })).toBeTruthy()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add 4 moves to Q1 shuffle' })))

    expect(importProposalRows).toHaveBeenCalledTimes(1)
    expect(importProposalRows).toHaveBeenCalledWith(
      {
        proposalId: 'p1',
        rows: [
          { detachment_id: 'd1', employee_id: 'e-ana', label: null },
          { detachment_id: 'd2', employee_id: 'e-ben', label: null },
          { detachment_id: 'd4', employee_id: 'e-cy', label: null },
          { detachment_id: 'd5', employee_id: 'e-ben', label: null },
        ],
      },
      { revalidate: false },
    )
    expect(onImported).toHaveBeenCalledWith({ proposalId: 'p1', upserted: 4, rows }, ['d1', 'd2', 'd4', 'd5'])
    expect(refresh).not.toHaveBeenCalled()
  })

  it('sends a label row when the admin accepts the suggested label', async () => {
    importProposalRows.mockResolvedValue({ ok: true, data: { proposalId: 'p1', upserted: 3, rows: null } })
    renderDialog()
    await pickAndWait()
    fireEvent.change(screen.getByLabelText('SA for row 5'), { target: { value: '__label__' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add 3 moves to Q1 shuffle' })))
    expect(importProposalRows.mock.calls[0][0].rows).toContainEqual({ detachment_id: 'd5', employee_id: null, label: 'New SA - Zed Nobody' })
    expect(onImported).toHaveBeenCalledWith({ proposalId: 'p1', upserted: 3, rows: null }, expect.any(Array))
  })

  it('a refused batch lists each refused row with a fixed sentence and writes nothing locally', async () => {
    importProposalRows.mockResolvedValue({
      error: 'Some rows were refused, so nothing was imported. Fix them and import again.',
      refused: [
        { index: 3, detachmentId: 'd5', problem: 'inactive_target' },
        { index: 1, detachmentId: 'd2', problem: 'something_new' },
      ],
    })
    await settleAll()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add 4 moves to Q1 shuffle' })))

    const alert = await screen.findByTestId('import-error')
    expect(alert.textContent).toContain('Some rows were refused, so nothing was imported.')
    const items = within(screen.getByTestId('import-refused')).getAllByRole('listitem').map((li) => li.textContent)
    expect(items).toEqual([
      'Row 5, Epsilon Square: This SA is no longer active.',
      'Row 3, Beta Mall: This row was refused.',
    ])
    expect(onImported).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    // The dialog stays open on the same choices so the admin can fix and retry.
    expect(screen.getByRole('button', { name: 'Add 4 moves to Q1 shuffle' })).toBeTruthy()
  })

  it('shows an action error as is, but a REJECTED call as fixed retry text + breadcrumb + one refresh (h34)', async () => {
    importProposalRows.mockResolvedValueOnce({ error: 'That proposal is no longer a draft, so it cannot be changed. Refresh the page.' })
    await settleAll()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add 4 moves to Q1 shuffle' })))
    expect((await screen.findByTestId('import-error')).textContent).toMatch(/no longer a draft/)
    expect(refresh).not.toHaveBeenCalled()

    importProposalRows.mockRejectedValueOnce(new Error('connection reset by 10.0.0.7'))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add 4 moves to Q1 shuffle' })))
    await waitFor(() => expect(screen.getByTestId('import-error').textContent).toBe('Import failed — check your connection and try again. It may already be saved.'))
    expect(document.body.textContent).not.toContain('10.0.0.7')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-territories:import')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onImported).not.toHaveBeenCalled()
  })

  it('a REJECTED call with the server unreachable does not refresh: the connection toast shows and the fixed text stays', async () => {
    stubPing({ reachable: false })
    importProposalRows.mockRejectedValueOnce(new Error('connection reset'))
    await settleAll()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add 4 moves to Q1 shuffle' })))
    await waitFor(() => expect(screen.getByTestId('import-error').textContent).toBe('Import failed — check your connection and try again. It may already be saved.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByTestId('import-error').textContent).toContain('It may already be saved.')
    expect(onImported).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('keyboard and focus', () => {
  function Harness() {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Import
        </button>
        {open ? (
          <ImportDialog proposalId="p1" proposalName="Q1 shuffle" stores={STORES} sas={SAS} onClose={() => setOpen(false)} onImported={onImported} />
        ) : null}
      </>
    )
  }

  it('Escape closes the dialog and focus returns to the Import button', () => {
    render(<Harness />)
    const button = screen.getByRole('button', { name: 'Import' })
    button.focus()
    fireEvent.click(button)
    expect(screen.getByRole('dialog', { name: /Import moves into/ })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(button)
  })

  it('Cancel closes it too, and Escape is ignored while the import is in flight', async () => {
    let release: (v: unknown) => void = () => {}
    importProposalRows.mockReturnValue(new Promise((r) => (release = r)))
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    await pickAndWait()
    fireEvent.change(screen.getByLabelText('SA for row 5'), { target: { value: 'e-ben' } })
    fireEvent.click(screen.getByRole('button', { name: /^Add 3 moves/ }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeTruthy()
    await act(async () => release({ error: 'x' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('create-employee link on an unknown SA', () => {
  it('an "SA is not in the app" attention row links to the employee form when the viewer may use it', async () => {
    render(
      <ImportDialog proposalId="p1" proposalName="Q1 shuffle" stores={STORES} sas={SAS} canCreateEmployee onClose={onClose} onImported={onImported} />,
    )
    await pickAndWait()
    const rows = screen.getAllByTestId('attention-row')
    const unknown = rows.find((r) => r.getAttribute('data-row') === '5') as HTMLElement
    const note = within(unknown).getByTestId('attention-create-employee')
    expect(note.textContent).toBe('Not in the app yet — create the employee, then assign')
    expect(within(note).getByRole('link', { name: 'create the employee' }).getAttribute('href')).toBe(
      '/dashboard/admin/human-resources/employees/new',
    )
    // The row that only needs a store choice has no SA problem, so no hint.
    const store = rows.find((r) => r.getAttribute('data-row') === '4') as HTMLElement
    expect(within(store).queryByTestId('attention-create-employee')).toBeNull()
  })

  it('without the right the hint is plain text', async () => {
    renderDialog()
    await pickAndWait()
    expect(screen.getByTestId('attention-create-employee')).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'create the employee' })).toBeNull()
  })
})

describe('R2-B1: a store the proposal already moves', () => {
  const covered = (id: string, code: string, name: string): ClassifiedStore => ({
    ...classified(id, code, name),
    assignee: { kind: 'sa', employeeId: 'e-ana' },
  })
  const withCovered = [...STORES, covered('d7', 'T-1007', 'Eta Heights'), covered('d8', 'T-1008', 'Theta Park')]
  const CSV_COVERED = ['Store Code,Store Name,SA Name', 'T-1007,,Ana Rivera', 'T-1008,,Ana Rivera'].join('\r\n')

  it('lets a row naming the current SA through when the proposal holds a move for that store', async () => {
    render(
      <ImportDialog
        proposalId="p1"
        proposalName="Q1 shuffle"
        stores={withCovered}
        proposalStoreIds={['d7']}
        sas={SAS}
        onClose={onClose}
        onImported={onImported}
      />,
    )
    await pickAndWait(CSV_COVERED)
    // d7 has a saved move, so Ana is a change there; d8 is a real no-op.
    expect(within(screen.getByTestId('import-matched')).getByText(/Row 2: Eta Heights/)).toBeTruthy()
    expect(within(screen.getByTestId('import-rejected')).getByText(/Row 3: T-1008/)).toBeTruthy()
    expect(within(screen.getByTestId('import-rejected')).getByText(/Already covered by this SA/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add 1 move to Q1 shuffle' })).toBeTruthy()
  })
})

describe('R2-F1: a settled row onto the SA who already covers the store', () => {
  const coveredBy = (id: string, code: string, name: string, employeeId: string): ClassifiedStore => ({
    ...classified(id, code, name),
    assignee: { kind: 'sa', employeeId },
  })
  // Two stores share a code, so the row needs a store confirm; d9 is already Ben's.
  const stores = [coveredBy('d9', 'T-1010', 'Iota North', 'e-ben'), classified('d10', 'T-1010', 'Iota South')]
  const csv = ['Store Code,Store Name,SA Name', 'T-1010,,Ben Cruz'].join('\r\n')

  it('lists it under "Already covered", not Matched, with no repeat note, and writes nothing for it', async () => {
    render(<ImportDialog proposalId="p1" proposalName="Q1 shuffle" stores={stores} sas={SAS} onClose={onClose} onImported={onImported} />)
    await pickAndWait(csv)
    fireEvent.change(screen.getByLabelText('Store for row 2'), { target: { value: 'd9' } })
    expect(heading(/^Matched \(0\)$/)).toBeTruthy()
    expect(heading(/^Already covered \(1\)$/)).toBeTruthy()
    expect(within(screen.getByTestId('import-covered')).getByText(/Row 2: Iota North \(T-1010\) → Ben Cruz/)).toBeTruthy()
    expect(screen.queryByTestId('import-repeats')).toBeNull()
    expect((screen.getByRole('button', { name: 'Add 0 moves to Q1 shuffle' }) as HTMLButtonElement).disabled).toBe(true)

    // The admin can reopen it and pick the other store, which is a real move.
    fireEvent.click(screen.getByRole('button', { name: 'Change row 2' }))
    fireEvent.change(screen.getByLabelText('Store for row 2'), { target: { value: 'd10' } })
    expect(heading(/^Matched \(1\)$/)).toBeTruthy()
    expect(screen.queryByTestId('import-covered')).toBeNull()
    expect(screen.getByRole('button', { name: 'Add 1 move to Q1 shuffle' })).toBeTruthy()
  })

  it('a store with a saved proposal move is not "already covered" (R2-B1 rule)', async () => {
    render(
      <ImportDialog proposalId="p1" proposalName="Q1 shuffle" stores={stores} proposalStoreIds={['d9']} sas={SAS} onClose={onClose} onImported={onImported} />,
    )
    await pickAndWait(csv)
    fireEvent.change(screen.getByLabelText('Store for row 2'), { target: { value: 'd9' } })
    expect(heading(/^Matched \(1\)$/)).toBeTruthy()
    expect(screen.queryByTestId('import-covered')).toBeNull()
  })
})
