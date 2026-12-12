// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'

// Import card (plan Task 14): the file is reduced in the browser, uploaded in chunks, and the admin sees the match rate before
// confirming. Actions and the reducer are mocked. Synthetic data only.

const mocks = vi.hoisted(() => ({
  reduce: vi.fn(),
  chunk: vi.fn(),
  finish: vi.fn(),
  confirm: vi.fn(),
  preview: vi.fn(),
  applyLoose: vi.fn(),
  undoLoose: vi.fn(),
}))
vi.mock('@/lib/mcdo-form/import/reduce-workbook', () => ({ reduceWorkbook: mocks.reduce }))
vi.mock('../actions', () => ({ importMcdoChunk: mocks.chunk, finishMcdoImport: mocks.finish, confirmImport: mocks.confirm, previewLooseDuplicates: mocks.preview, applyLooseDuplicates: mocks.applyLoose, undoLooseDuplicates: mocks.undoLoose }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

import McdoImportCard from '../McdoImportCard'
import { CHUNK_ROW_KEYS } from '@/lib/mcdo-form/import/chunks'

const IMPORT_ID = 'bbbbbbbb-0000-4000-8000-000000000001'
const SUMMARY = {
  eaglewatchRows: 3467, matchedRows: 3120, skippedAsDuplicate: 41, resolvedUncertain: 2, ours: 3070, alreadyLinked: 7,
  ambiguous: 12, unmatched: 335, stale: 1, failed: 0, totalRows: 16301, matchRatePct: 90,
}
const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    responseId: String(i + 1), storeNumber: '101', dateReported: '2026-10-05', whenDate: null, mcdoType: 'Theft Incident', agency: i % 2 === 0 ? 'EAGLEWATCH' : 'OTHER GUARDS INC',
  }))

const pick = (name = 'responses.csv') => {
  const f = Object.assign(new File(['x'], name), { arrayBuffer: async () => new ArrayBuffer(1) })
  fireEvent.change(screen.getByLabelText(/McDo responses file/), { target: { files: [f] } })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.reduce.mockResolvedValue({ rows: rows(4500), warnings: ['2 rows have no response ID and were skipped.'], totalRows: 4502 })
  mocks.chunk.mockImplementation(async () => ({ ok: true, data: { importId: IMPORT_ID, accepted: 2000, totalRows: 2000 } }))
  mocks.finish.mockResolvedValue({ ok: true, data: { importId: IMPORT_ID, summary: SUMMARY } })
  mocks.confirm.mockResolvedValue({ ok: true, data: { importId: IMPORT_ID } })
})
afterEach(() => cleanup())

describe('McdoImportCard', () => {
  it('reads the file in the browser, uploads 2 000-row chunks without any text fields, then shows the summary and match rate', async () => {
    render(<McdoImportCard latestImport={null} importConfirmedAt={null} canEdit />)
    pick()
    expect(await screen.findByText(/4500 responses read, 2250 from EAGLEWATCH/)).toBeTruthy()
    expect(screen.getByText(/no response ID/)).toBeTruthy()
    expect(mocks.chunk).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /Upload and match/ }))
    expect(mocks.chunk).not.toHaveBeenCalled() // nothing until the dialog is confirmed
    fireEvent.click(await dialogBtn('Upload and match'))

    await waitFor(() => expect(mocks.finish).toHaveBeenCalledWith(IMPORT_ID))
    expect(mocks.chunk).toHaveBeenCalledTimes(3) // 2000 + 2000 + 500
    expect(mocks.chunk.mock.calls[0][0]).toBeNull()
    expect(mocks.chunk.mock.calls[1][0]).toBe(IMPORT_ID)
    expect(mocks.chunk.mock.calls.map((c) => c[1].length)).toEqual([2000, 2000, 500])
    for (const call of mocks.chunk.mock.calls) {
      for (const row of call[1]) expect(Object.keys(row).sort()).toEqual([...CHUNK_ROW_KEYS].sort()) // the allowlist: matching fields plus the fingerprint (hashes and numbers), never a text field
    }
    expect(await screen.findByText(/Match rate: 90\.0%/)).toBeTruthy()
    expect(screen.getByText(/3120 of 3467 EAGLEWATCH responses/)).toBeTruthy()
    expect(screen.getByText(/Set aside as duplicates.*: 41/)).toBeTruthy()
  })

  it('does not confirm until the admin has seen the summary and confirms in the dialog', async () => {
    render(<McdoImportCard latestImport={{ id: IMPORT_ID, filename: 'earlier.csv', confirmed: false, finishedAt: '2026-11-13T02:00:00Z', summary: SUMMARY }} importConfirmedAt={null} canEdit />)
    expect(screen.getByText(/Match rate: 90\.0%/)).toBeTruthy()
    expect(screen.getByText(/waiting for your check/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Confirm import/ }))
    expect(mocks.confirm).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Confirm import'))
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith(IMPORT_ID))
    await waitFor(() => expect(screen.getByText('confirmed')).toBeTruthy())
    expect(screen.queryByRole('button', { name: /Confirm import/ })).toBeNull()
  })

  it('shows a fixed sentence when the file cannot be read, and uploads nothing', async () => {
    mocks.reduce.mockRejectedValueOnce(new Error('zip: unexpected end at /tmp/secret'))
    render(<McdoImportCard latestImport={null} importConfirmedAt={null} canEdit />)
    pick('bad.xlsx')
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Could not read that file')
    expect(alert.textContent).not.toContain('/tmp/secret')
    expect((screen.getByRole('button', { name: /Upload and match/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('stops at the first refused chunk and does not finish', async () => {
    mocks.chunk.mockResolvedValueOnce({ error: 'A row carries a field the import does not accept.' })
    render(<McdoImportCard latestImport={null} importConfirmedAt={null} canEdit />)
    pick()
    await screen.findByText(/responses read/)
    fireEvent.click(screen.getByRole('button', { name: /Upload and match/ }))
    fireEvent.click(await dialogBtn('Upload and match'))
    await waitFor(() => expect(mocks.chunk).toHaveBeenCalledTimes(1))
    expect(mocks.finish).not.toHaveBeenCalled()
  })

  it('is read-only without edit access', () => {
    render(<McdoImportCard latestImport={null} importConfirmedAt={null} canEdit={false} />)
    expect((screen.getByLabelText(/McDo responses file/) as HTMLInputElement).disabled).toBe(true)
  })

  describe('likely duplicates (#2387)', () => {
    const PREVIEW_ID = 'cccccccc-0000-4000-8000-000000000001'
    const LOOSE = {
      importId: IMPORT_ID, previewId: PREVIEW_ID, previewedAt: '2026-11-20T01:00:00Z', applyState: null, wouldApply: 3, alreadySent: 1, uncertain: 1, other: 2, weak: 4,
      unavailable: 0, rejectedNumbers: 0, rejectedTime: 0, applied: 0, stale: 0, sentSince: 0, refused: 0, looseLinks: 0,
      sample: [{ responseId: '9001', uirId: 'aaaaaaaa-1111-4000-8000-000000000001', score: 0.62, margin: 0.3 }], alreadySentList: [], uncertainList: [],
    }
    const latest = (loose: unknown) => ({ id: IMPORT_ID, filename: 'r.xlsx', confirmed: false, finishedAt: null, summary: SUMMARY, loose }) as any

    it('shows the counts, keeps the tick OFF and the Apply button disabled until it is ticked, then applies exactly the reviewed generation', async () => {
      mocks.applyLoose.mockResolvedValue({ ok: true, data: { applied: 3, stale: 0, sentSince: 0, refused: 0, failed: 0 } })
      render(<McdoImportCard latestImport={latest(LOOSE)} importConfirmedAt={null} canEdit />)
      expect(screen.getByText(/Would be set aside as duplicates: 3/)).toBeTruthy()
      const tick = screen.getByRole('checkbox', { name: /Also skip 3 likely duplicates/ }) as HTMLInputElement
      expect(tick.checked).toBe(false)
      const apply = screen.getByRole('button', { name: /^Apply/ }) as HTMLButtonElement
      expect(apply.disabled).toBe(true)
      fireEvent.click(tick)
      fireEvent.click(apply)
      expect(mocks.applyLoose).not.toHaveBeenCalled() // nothing until the dialog is confirmed
      fireEvent.click(await dialogBtn('Set aside'))
      await waitFor(() => expect(mocks.applyLoose).toHaveBeenCalledWith(IMPORT_ID, PREVIEW_ID))
    })

    it('has no apply control before a check was run, and the check button calls the preview action', async () => {
      mocks.preview.mockResolvedValue({ ok: true, data: LOOSE })
      render(<McdoImportCard latestImport={latest(null)} importConfirmedAt={null} canEdit />)
      expect(screen.queryByRole('checkbox', { name: /Also skip/ })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: /Check for likely duplicates/ }))
      await waitFor(() => expect(mocks.preview).toHaveBeenCalledWith(IMPORT_ID))
      expect(await screen.findByRole('checkbox', { name: /Also skip 3 likely duplicates/ })).toBeTruthy()
    })

    it('offers the bulk undo only while loose links exist, and is read-only without edit access', async () => {
      mocks.undoLoose.mockResolvedValue({ ok: true, data: { undone: 3, changed: 0, failed: 0 } })
      const { rerender } = render(<McdoImportCard latestImport={latest({ ...LOOSE, applyState: 'applied', applied: 3, looseLinks: 3 })} importConfirmedAt={null} canEdit />)
      fireEvent.click(screen.getByRole('button', { name: /Undo this import's 3/ }))
      fireEvent.click(await dialogBtn('Undo links'))
      await waitFor(() => expect(mocks.undoLoose).toHaveBeenCalledWith(IMPORT_ID))
      rerender(<McdoImportCard latestImport={latest(LOOSE)} importConfirmedAt={null} canEdit={false} />)
      expect((screen.getByRole('button', { name: /Check again/ }) as HTMLButtonElement).disabled).toBe(true)
    })

    describe('earlier imports (#2398)', () => {
      const EARLIER_ID = 'bbbbbbbb-0000-4000-8000-000000000002'
      const earlier = [{ id: EARLIER_ID, filename: 'october.csv', finishedAt: '2026-10-20T02:00:00Z', looseLinks: 5 }]

      it('an older import with likely-duplicate links has its own undo button that undoes THAT import, and its row goes away at zero', async () => {
        mocks.undoLoose.mockResolvedValue({ ok: true, data: { undone: 5, changed: 0, failed: 0 } })
        render(<McdoImportCard latestImport={latest(LOOSE)} earlierLooseImports={earlier} importConfirmedAt={null} canEdit />)
        expect(screen.getByText(/october\.csv/)).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: /Undo this import's 5/ }))
        fireEvent.click(await dialogBtn('Undo links'))
        await waitFor(() => expect(mocks.undoLoose).toHaveBeenCalledWith(EARLIER_ID))
        expect(mocks.undoLoose).not.toHaveBeenCalledWith(IMPORT_ID)
        await waitFor(() => expect(screen.queryByText(/october\.csv/)).toBeNull())
      })

      it('after a partial undo, the revalidated server count is used as is: the row and its retry button stay with the right count', async () => {
        mocks.undoLoose.mockResolvedValue({ ok: true, data: { undone: 4, changed: 0, failed: 1 } })
        const { rerender } = render(<McdoImportCard latestImport={latest(LOOSE)} earlierLooseImports={earlier} importConfirmedAt={null} canEdit />)
        fireEvent.click(screen.getByRole('button', { name: /Undo this import's 5/ }))
        fireEvent.click(await dialogBtn('Undo links'))
        await waitFor(() => expect(screen.getByRole('button', { name: /Undo this import's 1 / })).toBeTruthy()) // local shrink 5 - 4
        rerender(<McdoImportCard latestImport={latest(LOOSE)} earlierLooseImports={[{ ...earlier[0], looseLinks: 1 }]} importConfirmedAt={null} canEdit />) // the page revalidated: 1 left
        expect(screen.getByText(/october\.csv/)).toBeTruthy()
        expect(screen.getByRole('button', { name: /Undo this import's 1 / })).toBeTruthy()
      })

      it('the older import undo is disabled without edit access', () => {
        render(<McdoImportCard latestImport={latest(LOOSE)} earlierLooseImports={earlier} importConfirmedAt={null} canEdit={false} />)
        expect((screen.getByRole('button', { name: /Undo this import's 5/ }) as HTMLButtonElement).disabled).toBe(true)
      })
    })
  })
})
