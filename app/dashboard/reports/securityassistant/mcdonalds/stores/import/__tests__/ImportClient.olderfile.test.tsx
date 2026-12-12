import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { conflictSeen, type ImportPlan, type FieldChange } from '@/lib/mcdo-stores/import/types'

const h = vi.hoisted(() => ({ parseImport: vi.fn(), commitImport: vi.fn(), reviseImportPlan: vi.fn() }))
vi.mock('../actions', () => h)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('../DoneReconcilePanel', () => ({ default: () => null }))
const csv = vi.hoisted(() => vi.fn(() => 'csv'))
vi.mock('@/lib/mcdo-stores/import/diff-csv', () => ({ buildDiffCsv: csv }))

import ImportClient from '../ImportClient'

afterEach(cleanup)

// Fully synthetic plan, nothing in any bucket.
const basePlan: ImportPlan = {
  quarter: 'Sep 2026', newRows: [], changedClean: [], changedConflict: [], reopened: [], closed: [], unchangedCount: 3,
  warnings: [], completeness: { parsedPresent: 3, currentActive: 3, closuresPaused: false, closeConfirmRequired: false },
  columnBlanking: [], blanksApplied: [], layoutSuspectSheets: [],
}
const older = { fileSavedAt: '2026-08-01T04:00:00.000Z', basis: 'workbook' as const, liveAsOf: '2026-09-10T04:00:00.000Z', liveBasis: 'import' as const }

async function upload(plan: ImportPlan) {
  h.parseImport.mockResolvedValue({ ok: true, importId: 'imp1', plan, payloadRev: 2 })
  const { container } = render(<ImportClient canEdit />)
  const file = new File(['store_code,store_name\n1,Alpha\n'], 'stores.csv', { type: 'text/csv' })
  fireEvent.change(container.querySelector('input[name="file"]')!, { target: { files: [file] } })
  fireEvent.change(container.querySelector('input[name="quarter"]')!, { target: { value: 'Sep 2026' } })
  fireEvent.submit(container.querySelector('form')!)
  return screen.findByRole('button', { name: 'Confirm import' })
}

// After a refusal the error (or new checkbox) can paint while the Confirm transition is still pending (button disabled, "Importing…"):
// a click then is ignored, as it is for a real operator. Wait for the transition to end before the next click.
const idle = (b: HTMLElement) => waitFor(() => expect(b.textContent).toBe('Confirm import'))

// Same race for a refused Revise: the refusal text paints while the Revise transition is still pending, so the row's Edit button is still disabled.
// Wait until it is enabled before clicking it.
const enabled = (name: string) => waitFor(() => expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(false))

beforeEach(() => { h.parseImport.mockReset(); h.commitImport.mockReset(); h.reviseImportPlan.mockReset() })

describe('ImportClient: a file older than the live data', () => {
  it('sends the browser last-modified date with the upload', async () => {
    await upload(basePlan)
    const fd = h.parseImport.mock.calls[0][0] as FormData
    expect(fd.get('fileLastModified')).toEqual(expect.stringMatching(/^\d+$/))
  })

  it('keeps Confirm disabled until "I know this file is older" is ticked, then confirms with confirmOlder', async () => {
    const confirm = await upload({ ...basePlan, olderFile: older })
    expect(screen.getByText(/This file looks older than the stores already in the system/)).toBeTruthy()
    expect(screen.getByText(/Applying it would roll stores back/)).toBeTruthy()
    expect((confirm as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByLabelText('I know this file is older'))
    expect((confirm as HTMLButtonElement).disabled).toBe(false)

    h.commitImport.mockResolvedValue({ ok: true, counts: { new: 0, changedClean: 0, changedConflict: 0, closed: 0, reopened: 0 }, matches: { high: [], medium: [] } })
    fireEvent.click(confirm)
    await waitFor(() => expect(h.commitImport).toHaveBeenCalled())
    expect(h.commitImport.mock.calls[0][0]).toMatchObject({ importId: 'imp1', confirmOlder: true })

    // unticking disables it again
  })

  it('unticking the box disables Confirm again', async () => {
    const confirm = await upload({ ...basePlan, olderFile: older })
    const box = screen.getByLabelText('I know this file is older')
    fireEvent.click(box); fireEvent.click(box)
    expect((confirm as HTMLButtonElement).disabled).toBe(true)
  })

  it('a file that is not older shows no banner and Confirm is enabled', async () => {
    const confirm = await upload(basePlan)
    expect(screen.queryByLabelText('I know this file is older')).toBeNull()
    expect((confirm as HTMLButtonElement).disabled).toBe(false)
  })

  it('a server refusal with needConfirmOlder clears the tick', async () => {
    const confirm = await upload({ ...basePlan, olderFile: older })
    fireEvent.click(screen.getByLabelText('I know this file is older'))
    h.commitImport.mockResolvedValue({ error: 'This file is older', needConfirmOlder: true })
    fireEvent.click(confirm)
    await screen.findByText('This file is older')
    expect((screen.getByLabelText('I know this file is older') as HTMLInputElement).checked).toBe(false)
  })

  it('R1-B4: a refusal that carries the older-file details shows the acknowledgement on a preview that lacked it', async () => {
    const confirm = await upload(basePlan)
    expect(screen.queryByLabelText('I know this file is older')).toBeNull()
    h.commitImport.mockResolvedValueOnce({ error: 'This file is older', needConfirmOlder: true, olderFile: older })
    fireEvent.click(confirm)
    const box = await screen.findByLabelText('I know this file is older')
    await idle(confirm)
    expect((confirm as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(box)
    expect((confirm as HTMLButtonElement).disabled).toBe(false)
    h.commitImport.mockResolvedValue({ ok: true, counts: { new: 0, changedClean: 0, changedConflict: 0, closed: 0, reopened: 0 }, matches: { high: [], medium: [] } })
    fireEvent.click(confirm)
    await waitFor(() => expect(h.commitImport).toHaveBeenCalledTimes(2))
    expect(h.commitImport.mock.calls[1][0]).toMatchObject({ confirmOlder: true })
  })
})

// The preview the operator confirms is bound to what the server will do: the closures it shows (closeIds) and the payload revision it was built from.
describe('ImportClient: closures and revision travel with Confirm', () => {
  const closed = (...ids: string[]) => ids.map((id) => ({ key: id, id, store_code: id, store_name: id }))
  const needing = (...ids: string[]): ImportPlan => ({ ...basePlan, closed: closed(...ids), completeness: { ...basePlan.completeness, closeConfirmRequired: true } })
  const okResult = (plan: ImportPlan) => ({ ok: true, counts: { new: 0, changedClean: 0, changedConflict: 0, closed: 0, reopened: 0 }, matches: { high: [], medium: [] }, plan })

  it('sends the ids of the closures the preview shows and the revision it holds', async () => {
    const confirm = await upload(needing('s1', 's2'))
    fireEvent.click(screen.getByLabelText(/Yes, close these/))
    h.commitImport.mockResolvedValue(okResult(basePlan))
    fireEvent.click(confirm)
    await waitFor(() => expect(h.commitImport).toHaveBeenCalled())
    expect(h.commitImport.mock.calls[0][0]).toMatchObject({ importId: 'imp1', closeIds: ['s1', 's2'], payloadRev: 2, confirmClose: true })
  })

  // Failure caught: a refresh that crossed the close-confirm threshold left the new checkbox hidden (or an old tick standing), so the operator could
  // not confirm the closures the server now wanted, or confirmed ones they had not seen.
  it('a refusal that carries the current plan swaps the preview, shows the close checkbox that plan needs UNTICKED, and keeps the new revision', async () => {
    const confirm = await upload(basePlan)
    expect(screen.queryByLabelText(/Yes, close these/)).toBeNull()
    h.commitImport.mockResolvedValueOnce({ error: 'The preview changed since you reviewed it', plan: needing('s1', 's2', 's3'), payloadRev: 5, needConfirm: true })
    fireEvent.click(confirm)
    const box = await screen.findByLabelText(/Yes, close these 3 stores/)
    await idle(confirm)
    expect((box as HTMLInputElement).checked).toBe(false)
    h.commitImport.mockResolvedValue(okResult(basePlan))
    fireEvent.click(box)
    fireEvent.click(confirm)
    await waitFor(() => expect(h.commitImport).toHaveBeenCalledTimes(2))
    expect(h.commitImport.mock.calls[1][0]).toMatchObject({ closeIds: ['s1', 's2', 's3'], payloadRev: 5, confirmClose: true })
  })

  // Failure caught: a tick given for stores s1..s3 stayed on when the refreshed plan closed s1,s2,s4 (same count): the operator confirmed a store they never saw.
  it('a refresh with the same number of closures but one store swapped unticks the close confirmation', async () => {
    const confirm = await upload(needing('s1', 's2', 's3'))
    fireEvent.click(screen.getByLabelText(/Yes, close these/))
    expect((screen.getByLabelText(/Yes, close these/) as HTMLInputElement).checked).toBe(true)
    h.commitImport.mockResolvedValueOnce({ error: 'The preview changed since you reviewed it', plan: needing('s1', 's2', 's4'), payloadRev: 3 })
    fireEvent.click(confirm)
    await screen.findByText('The preview changed since you reviewed it')
    expect((screen.getByLabelText(/Yes, close these/) as HTMLInputElement).checked).toBe(false)
  })

  it('the done screen\'s CSV is built from the plan the server committed, not the preview it replaced', async () => {
    const confirm = await upload(basePlan)
    const committed: ImportPlan = { ...basePlan, quarter: 'Committed Q' }
    h.commitImport.mockResolvedValue(okResult(committed))
    URL.createObjectURL = vi.fn(() => 'blob:x'); URL.revokeObjectURL = vi.fn()
    fireEvent.click(confirm)
    await screen.findByText(/Imported —/)
    fireEvent.click(screen.getByText('Download diff CSV'))
    expect(csv).toHaveBeenLastCalledWith(expect.objectContaining({ quarter: 'Committed Q' }))
  })

  it('the revision a refusal carries is the one the next Confirm sends', async () => {
    const confirm = await upload(basePlan)
    // the Revise control lives in DiffPreview rows; the refusal path is the same adoptPlan used by Confirm, so drive it through a Confirm refusal
    h.commitImport.mockResolvedValueOnce({ error: 'x', plan: { ...basePlan, unchangedCount: 9 }, payloadRev: 7 })
    fireEvent.click(confirm)
    await screen.findByText('x')
    await idle(confirm)
    h.commitImport.mockResolvedValue(okResult(basePlan))
    fireEvent.click(confirm)
    await waitFor(() => expect(h.commitImport).toHaveBeenCalledTimes(2))
    expect(h.commitImport.mock.calls[1][0]).toMatchObject({ payloadRev: 7 })
  })
})

// A conflict row ("Needs review") with a choice, and the row editor on it.
describe('ImportClient: conflict choices and the row editor follow the preview they were made on', () => {
  const nrow = (rgm_name: string) => ({ store_code: '3', store_name: 'Gamma', region: null, pc: null, om_name: null, om_phone: null, om_email: null, oc_name: null, oc_phone: null, oc_email: null, rgm_name, rgm_contact: null, rgm_email: null })
  const withConflict = (changes: FieldChange[], rgm = 'Bob'): ImportPlan => ({ ...basePlan, changedConflict: [{ key: '3|gamma', id: 's3', row: nrow(rgm), changes, reopen: false }] })
  const rgm = (to: string): FieldChange => ({ field: 'rgm_name', from: 'Ann', to })
  const email: FieldChange = { field: 'om_email', from: 'new@x', to: 'old@x' }
  const okResult = { ok: true, counts: { new: 0, changedClean: 0, changedConflict: 0, closed: 0, reopened: 0 }, matches: { high: [], medium: [] }, plan: basePlan }

  // Failure caught: a "Take file" choice made on one field kept applying after the refreshed preview showed another field changed too, so Confirm overwrote an edit nobody reviewed.
  it('Take file travels with the field changes the screen shows, and a refreshed preview with other changes drops the choice', async () => {
    const confirm = await upload(withConflict([rgm('Bob')]))
    fireEvent.click(screen.getByRole('button', { name: 'Take file' }))
    h.commitImport.mockResolvedValueOnce({ error: 'The preview changed since you reviewed it', plan: withConflict([rgm('Bob'), email]), payloadRev: 3 })
    fireEvent.click(confirm)
    expect(h.commitImport.mock.calls[0][0].decisions).toEqual([{ key: '3|gamma', take: 'file', seen: conflictSeen([rgm('Bob')]) }])
    await screen.findByText('The preview changed since you reviewed it')
    await idle(confirm)
    expect(screen.getByRole('button', { name: 'Take file' }).getAttribute('aria-pressed')).toBe('false')   // back to Keep mine: the operator chooses again
    h.commitImport.mockResolvedValue(okResult)
    fireEvent.click(confirm)
    await waitFor(() => expect(h.commitImport).toHaveBeenCalledTimes(2))
    expect(h.commitImport.mock.calls[1][0].decisions).toEqual([])
  })

  it('a refreshed preview whose conflict is unchanged keeps the choice', async () => {
    const confirm = await upload(withConflict([rgm('Bob')]))
    fireEvent.click(screen.getByRole('button', { name: 'Take file' }))
    h.commitImport.mockResolvedValueOnce({ error: 'The preview changed since you reviewed it', plan: { ...withConflict([rgm('Bob')]), unchangedCount: 9 }, payloadRev: 3 })
    fireEvent.click(confirm)
    await screen.findByText('The preview changed since you reviewed it')
    expect(screen.getByRole('button', { name: 'Take file' }).getAttribute('aria-pressed')).toBe('true')
  })

  // Failure caught: after another tab saved the row, this tab's open editor still held the old values; Save sent all of them with the NEW revision and undid the other tab's edit.
  it('a Revise refused because the preview moved on closes the open row editor', async () => {
    await upload(withConflict([rgm('Bob')]))
    fireEvent.click(screen.getByRole('button', { name: 'Edit Gamma' }))
    expect(screen.getByRole('button', { name: 'Save row' })).toBeTruthy()
    h.reviseImportPlan.mockResolvedValueOnce({ error: 'This preview was changed in another tab', plan: withConflict([rgm('Cy')], 'Cy'), payloadRev: 3 })
    fireEvent.click(screen.getByRole('button', { name: 'Save row' }))
    await screen.findByText('This preview was changed in another tab')
    expect(screen.queryByRole('button', { name: 'Save row' })).toBeNull()
    await enabled('Edit Gamma')
    fireEvent.click(screen.getByRole('button', { name: 'Edit Gamma' }))   // reopened: starts from the values of the new revision
    expect(((await screen.findByLabelText(/RGM name/, { selector: 'input' })) as HTMLInputElement).value).toBe('Cy')
  })

  // Failure caught: the closing threshold moved while the operator reviewed; the server asked for the close approval, the preview had no checkbox, so every Confirm failed the same way.
  it('a needConfirm refusal shows the close checkbox the preview lacked, unticked', async () => {
    const confirm = await upload({ ...basePlan, closed: [{ key: 's1', id: 's1', store_code: 's1', store_name: 's1' }] })
    expect(screen.queryByLabelText(/Yes, close these/)).toBeNull()
    h.commitImport.mockResolvedValueOnce({ error: 'This will close 1 stores — confirm to proceed.', needConfirm: true })
    fireEvent.click(confirm)
    const box = await screen.findByLabelText(/Yes, close these 1 stores/)
    await idle(confirm)
    expect((box as HTMLInputElement).checked).toBe(false)
    h.commitImport.mockResolvedValue(okResult)
    fireEvent.click(box)
    fireEvent.click(confirm)
    await waitFor(() => expect(h.commitImport).toHaveBeenCalledTimes(2))
    expect(h.commitImport.mock.calls[1][0]).toMatchObject({ confirmClose: true, closeIds: ['s1'] })
  })
})
