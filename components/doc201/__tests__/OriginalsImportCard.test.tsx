// @vitest-environment jsdom
// OriginalsImportCard: a run that stops halfway keeps what was saved and re-sends only the rest. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'

const h = vi.hoisted(() => ({ read: vi.fn(), preview: vi.fn(), record: vi.fn(), finish: vi.fn(), refresh: vi.fn(), dates: vi.fn() }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/doc201/originals-actions', () => ({ previewOriginals: h.preview, recordOriginalsChunk: h.record, recordSheetDatesChunk: h.dates, finishOriginalsImport: h.finish }))
vi.mock('@/lib/doc201/originals-sheet', async (orig) => ({ ...(await orig<typeof import('@/lib/doc201/originals-sheet')>()), readOriginalsWorkbook: h.read }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import OriginalsImportCard from '../OriginalsImportCard'

const toMark = Array.from({ length: 250 }, (_, n) => ({
  employeeId: `e${n}`, docKey: 'nbi_clearance' as const, generation: `g${n}`, receivedOn: '2026-03-10', expiry: '2027-03-01', guardCode: `G-${n}`, guardName: `Guard ${n}`,
  signature: `signed-${n}`, versionSignature: `signed-g${n}` as string | null,
}))
/** As a later read signs the same paper: under its own import id, so none of it may be sent. */
const resigned = (i: (typeof toMark)[number]) => ({ ...i, signature: `later-${i.signature}`, versionSignature: `later-${i.versionSignature}` })

/** What the file's first preview hands out; a later read's is ignored. */
const UPLOAD = { importId: 'upload-1', uploadToken: 'token-first', datesDone: 'done-first' as string | null }

beforeEach(() => {
  vi.clearAllMocks()
  stubPing()
  h.read.mockResolvedValue({ rows: [], toCheckTabFound: true, guardRows: 0 })
  h.preview.mockResolvedValue({ ok: true, data: { toMark, already: [], covered: [], skipped: [], ...UPLOAD } })
  h.finish.mockResolvedValue({ ok: true, data: { listed: 0, opened: 0, closed: 0 } })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

const marked = async ({ items }: { items: unknown[] }) => ({ ok: true, data: { outcomes: items.map(() => 'marked') } })
const sent = (call: number) => h.record.mock.calls[call][0].items.map((i: { employeeId: string }) => i.employeeId)

describe('OriginalsImportCard', () => {
  function pickFile() {
    render(<OriginalsImportCard />)
    const file = Object.assign(new File(['x'], 'tracker.xlsx'), { arrayBuffer: async () => new ArrayBuffer(1) })
    fireEvent.change(screen.getByLabelText('Tracker sheet (.xlsx)'), { target: { files: [file] } })
  }

  async function saveAll() {
    pickFile()
    fireEvent.click(await screen.findByRole('button', { name: 'Mark 250 originals received' }))
    fireEvent.click(await dialogBtn('Mark received'))
    return screen.findByRole('button', { name: 'Try the rest again' })
  }

  it('"Try the rest again" does not re-send an item undone or changed since the preview', async () => {
    h.record.mockImplementationOnce(marked).mockRejectedValueOnce(new Error('lost')).mockImplementation(marked)
    const retry = await saveAll()
    // Meanwhile: e200 was undone (no longer offered), e201 has a new document version.
    const fresh = toMark.filter((i) => i.employeeId !== 'e200').map((i) => (i.employeeId === 'e201' ? { ...i, generation: 'g-new' } : i)).map(resigned)
    h.preview.mockResolvedValue({ ok: true, data: { toMark: fresh, already: [], covered: [], skipped: [], importId: 'upload-2', uploadToken: 'token-later', datesDone: 'done-later' } })
    fireEvent.click(retry)
    await screen.findByText('Checked 250 of 250')
    // Every call is still the upload of this file's FIRST preview: a sync made since then is newer than the file.
    await waitFor(() => expect(h.finish).toHaveBeenCalledTimes(2))
    expect(h.finish.mock.calls.map((c) => c[0].uploadToken)).toEqual(['token-first', 'token-first'])
    expect(h.record.mock.calls.map((c) => c[0].uploadToken)).toEqual(['token-first', 'token-first', 'token-first'])
    // A sheet without dates: the first preview's proof that none is outstanding, on the retry too.
    expect(h.record.mock.calls.map((c) => c[0].datesDone)).toEqual(['done-first', 'done-first', 'done-first'])
    expect(sent(2)).toEqual(toMark.slice(202).map((i) => i.employeeId))
    expect(h.record.mock.calls[2][0].items[0]).toMatchObject({ signature: 'signed-202', versionSignature: 'signed-g202' })
    expect(screen.getByText('Already marked or changed since the preview: 2')).toBeTruthy()
  })

  it('a failed second chunk keeps the first one counted, and "Try the rest again" re-sends only the rest', async () => {
    h.record.mockImplementationOnce(marked).mockRejectedValueOnce(new Error('boom: internal detail')).mockImplementation(marked)
    const retry = await saveAll()

    expect(screen.getByText('Checked 200 of 250')).toBeTruthy()
    expect(screen.queryByText(/boom/)).toBeNull()
    // The repaint also runs when the run stops early.
    await waitFor(() => expect(h.finish).toHaveBeenCalledTimes(1))

    fireEvent.click(retry)
    await screen.findByText('Checked 250 of 250')
    expect(h.record).toHaveBeenCalledTimes(3)
    expect(sent(2)).toEqual(toMark.slice(200).map((i) => i.employeeId))
    expect(screen.getByText('Marked received: 250')).toBeTruthy()
  })

  it('a failed To check update keeps the saved result, and retrying updates the list without saving again', async () => {
    h.record.mockImplementation(marked)
    h.finish.mockRejectedValueOnce(new Error('lost'))
    pickFile()
    fireEvent.click(await screen.findByRole('button', { name: 'Mark 250 originals received' }))
    fireEvent.click(await dialogBtn('Mark received'))
    const update = await screen.findByRole('button', { name: 'Update the To check list' })
    expect(screen.getByText('Marked received: 250')).toBeTruthy()
    h.finish.mockResolvedValue({ ok: true, data: { listed: 12, opened: 3, closed: 5 } })
    fireEvent.click(update)
    await screen.findByText('To check: 12 papers (3 new, 5 settled)')
    expect(h.finish).toHaveBeenCalledTimes(2)
    expect(h.record).toHaveBeenCalledTimes(2)
  })

  it('an upload overtaken by a newer one says so and offers no retry that could only be refused again', async () => {
    h.record.mockImplementation(marked)
    h.finish.mockResolvedValue({ error: 'A newer upload already updated the To check list.', repainted: true, superseded: true })
    pickFile()
    fireEvent.click(await screen.findByRole('button', { name: 'Mark 250 originals received' }))
    fireEvent.click(await dialogBtn('Mark received'))
    expect(await screen.findByText(/A newer upload already updated/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Update the To check list' })).toBeNull()
  })

  const change = (n: number) => ({ employeeId: `e${n}`, docKey: 'nbi_clearance' as const, generation: `g${n}`, appExpiry: '2027-01-10', sheetExpiry: '2027-03-01', expired: false, guardCode: `G-${n}`, guardName: `Guard ${n}`, signature: `signed-date-${n}` })
  const unversioned = (list: typeof toMark, ...dated: number[]) => list.map((i, n) => (dated.includes(n) ? { ...i, versionSignature: null } : i))
  const plan = (list: typeof toMark) => ({ toMark: list, already: [], covered: [], skipped: [], ...UPLOAD })
  const withDates = () => h.preview.mockResolvedValueOnce({
    ok: true, data: { ...plan([]), datesDone: null, dates: { toChange: [change(0), change(1)], held: [] }, afterDates: plan(unversioned(toMark.slice(0, 2), 0, 1)) },
  })
  /** Every date is saved, each at a new version: `g0` becomes `g0-new`. */
  const changed = async ({ items }: { items: { generation: string }[] }) => ({
    ok: true, data: { outcomes: items.map(() => 'changed'), generations: items.map((i) => `${i.generation}-new`), versionSignatures: items.map((i) => `signed-${i.generation}-new`), settledSignatures: items.map((i) => `settled-${i.generation}`) },
  })
  /** One answer per date: 'changed' made version `<g>-new`, anything else made none. */
  const answered = (...outcomes: string[]) => ({ ok: true, data: {
    outcomes, generations: outcomes.map((o, n) => (o === 'changed' ? `g${n}-new` : null)), versionSignatures: outcomes.map((o, n) => (o === 'changed' ? `signed-g${n}-new` : null)),
    settledSignatures: outcomes.map((o, n) => (o === 'failed' || o === 'superseded' ? null : `settled-g${n}`)),
  } })
  async function changeAndMark() {
    pickFile()
    fireEvent.click(await screen.findByRole('button', { name: 'Change 2 dates and mark 2 originals received' }))
    fireEvent.click(await dialogBtn('Change and mark'))
  }

  // Failure caught: an original is marked against a date that was never saved, or the retry never gets to the originals.
  it('a stopped date save sends no originals, and "Try the rest again" then sends both', async () => {
    withDates()
    h.dates.mockResolvedValueOnce(answered('changed', 'failed')).mockImplementation(changed)
    h.record.mockImplementation(marked)
    await changeAndMark()
    const retry = await screen.findByRole('button', { name: 'Try the rest again' })
    expect(screen.getByText('Originals were not marked yet because some dates are not confirmed.')).toBeTruthy()
    expect(h.record).not.toHaveBeenCalled()
    h.preview.mockResolvedValue({ ok: true, data: { ...plan(toMark.slice(0, 2).map((i) => ({ ...i, generation: `${i.generation}-new` }))), datesDone: 'done-proven' } })
    fireEvent.click(retry)
    // e0's version was made before the stop and is still the one it is sent at.
    await screen.findByText('Marked received: 2')
    expect(h.dates.mock.calls[1][0].items.map((i: { employeeId: string }) => i.employeeId)).toEqual(['e1'])
    expect(h.record.mock.calls[0][0].items.map((i: { versionSignature: string }) => i.versionSignature)).toEqual(['signed-g0-new', 'signed-g1-new'])
    expect(screen.getByText('Dates changed: 2')).toBeTruthy()
    // The proof of both dates, e0's from before the stop; the receipts carry what the server answered to it.
    expect(h.preview.mock.calls.at(-1)![0].datesProof).toEqual({ uploadToken: 'token-first', papers: [0, 1].map((n) => ({ employeeId: `e${n}`, docKey: 'nbi_clearance', signature: `settled-g${n}` })) })
    expect(h.record.mock.calls[0][0].datesDone).toBe('done-proven')
  })

  // Failure caught: the proof got after the dates is lost with a stopped run, and the server refuses every retry.
  it('keeps the proof of the dates for a plain retry of the originals', async () => {
    withDates()
    h.dates.mockImplementation(changed)
    h.record.mockRejectedValueOnce(new Error('lost')).mockImplementation(marked)
    const offered = plan(toMark.slice(0, 2).map((i) => ({ ...i, generation: `${i.generation}-new` })))
    h.preview.mockResolvedValueOnce({ ok: true, data: { ...offered, datesDone: 'done-proven' } }).mockResolvedValue({ ok: true, data: { ...offered, datesDone: 'done-later' } })
    await changeAndMark()
    fireEvent.click(await screen.findByRole('button', { name: 'Try the rest again' }))
    await screen.findByText('Marked received: 2')
    expect(h.record.mock.calls.map((c) => c[0].datesDone)).toEqual(['done-proven', 'done-proven'])
  })

  // Failure caught: the read after the dates offers a paper the person never saw, and it is marked without a confirmation.
  it('marks only confirmed papers from the read after the dates, with their new versions', async () => {
    withDates()
    h.dates.mockImplementation(changed)
    h.record.mockImplementation(marked)
    h.preview.mockResolvedValue({ ok: true, data: { ...plan([{ ...toMark[0], generation: 'g0-new' }, toMark[5]].map(resigned)), importId: 'upload-2', uploadToken: 'token-later' } })
    await changeAndMark()
    await screen.findByText('Checked 2 of 2')
    expect(h.record).toHaveBeenCalledTimes(1)
    expect(h.record.mock.calls[0][0].items).toMatchObject([{ employeeId: 'e0', generation: 'g0-new' }])
    // The token, the paper's signature and the version the date save made: nothing signed by the read after the dates.
    expect(h.record.mock.calls[0][0]).toMatchObject({ uploadToken: 'token-first', items: [{ signature: 'signed-0', versionSignature: 'signed-g0-new' }] })
    expect(h.dates.mock.calls[0][0].items.map((i: { signature: string }) => i.signature)).toEqual(['signed-date-0', 'signed-date-1'])
    expect(screen.getByText('Already marked or changed since the preview: 1')).toBeTruthy()
  })

  // Failure caught: someone else moves a record between the confirm and the read after the dates (a replacement with the same
  // expiry too), and a date or a record version nobody confirmed is marked received.
  it('does not send a paper the read after the dates offers with another expiry, or at a version that is not this upload\'s', async () => {
    h.preview.mockResolvedValueOnce({
      ok: true, data: { ...plan([]), dates: { toChange: [change(0), change(1), change(3)], held: [] }, afterDates: plan(unversioned(toMark.slice(0, 4), 0, 1, 3)) },
    })
    h.dates.mockImplementation(changed)
    h.record.mockImplementation(marked)
    h.preview.mockResolvedValue({
      ok: true,
      data: plan([
        { ...toMark[0], generation: 'g0-new', expiry: '2027-02-15' }, { ...toMark[1], generation: 'g1-new' },
        { ...toMark[2], generation: 'g-moved' }, { ...toMark[3], generation: 'g-replaced' },
      ]),
    })
    pickFile()
    fireEvent.click(await screen.findByRole('button', { name: 'Change 3 dates and mark 4 originals received' }))
    fireEvent.click(await dialogBtn('Change and mark'))
    await screen.findByText('Checked 4 of 4')
    expect(h.record.mock.calls[0][0].items.map((i: { employeeId: string }) => i.employeeId)).toEqual(['e1'])
    expect(screen.getByText('Already marked or changed since the preview: 3')).toBeTruthy()
  })

  // Failure caught: the date answered 'already' (someone else's replacement holds it, or an answer was lost), and the upload marks
  // received whatever version is there now.
  it('does not send the original of a paper whose date this upload did not save itself', async () => {
    withDates()
    h.dates.mockResolvedValue(answered('changed', 'already'))
    h.record.mockImplementation(marked)
    h.preview.mockResolvedValue({ ok: true, data: plan([{ ...toMark[0], generation: 'g0-new' }, { ...toMark[1], generation: 'g-replaced' }]) })
    await changeAndMark()
    await screen.findByText('Checked 2 of 2')
    expect(h.record.mock.calls[0][0].items.map((i: { employeeId: string }) => i.employeeId)).toEqual(['e0'])
    expect(screen.getByText('Already marked or changed since the preview: 1')).toBeTruthy()
    expect(screen.getByText(/the next upload of the sheet offers it again/)).toBeTruthy()
  })

  // Failure caught: a paper with no version signature is sent because the app still offers it as confirmed, and the server
  // refuses the whole chunk: none of its originals is ever marked.
  it('never sends a paper whose date this upload did not save, also when it is offered just as confirmed', async () => {
    withDates()
    h.dates.mockResolvedValue(answered('changed', 'already'))
    h.record.mockImplementation(marked)
    h.preview.mockResolvedValue({ ok: true, data: plan([{ ...toMark[0], generation: 'g0-new' }, toMark[1]]) })
    await changeAndMark()
    await screen.findByText('Checked 2 of 2')
    expect(h.record.mock.calls[0][0].items.map((i: { employeeId: string }) => i.employeeId)).toEqual(['e0'])
    expect(screen.getByText('Already marked or changed since the preview: 1')).toBeTruthy()
  })

  // Failure caught: an upload without dates, overtaken by a newer one, goes on marking originals the newer sheet may have
  // withdrawn, or offers a retry that can only be refused again.
  it('stops at an originals chunk a newer upload overtook: no later chunk, no retry', async () => {
    h.record.mockImplementation(async ({ items }: { items: unknown[] }) => ({ ok: true, data: { outcomes: items.map((_, n) => (n ? 'superseded' : 'marked')) } }))
    h.finish.mockResolvedValue({ error: 'A newer upload already updated the To check list.', repainted: true, superseded: true })
    pickFile()
    fireEvent.click(await screen.findByRole('button', { name: 'Mark 250 originals received' }))
    fireEvent.click(await dialogBtn('Mark received'))
    expect(await screen.findByText(/A newer upload was saved after this preview/)).toBeTruthy()
    await screen.findByText(/A newer upload already updated/)
    expect(h.record).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Try the rest again' })).toBeNull()
    expect(screen.getByText('Marked received: 1')).toBeTruthy()
    expect(screen.getByText('Not confirmed yet: 249')).toBeTruthy()
  })

  // Failure caught: an upload left open while a newer one was saved sends originals against dates it may not change, or offers
  // a retry that can only be refused again.
  it('stops when a newer upload was saved after the preview: no originals, no retry', async () => {
    withDates()
    h.dates.mockResolvedValue(answered('changed', 'superseded'))
    h.finish.mockResolvedValue({ error: 'A newer upload already updated the To check list.', repainted: true, superseded: true })
    await changeAndMark()
    expect(await screen.findByText(/A newer upload was saved after this preview/)).toBeTruthy()
    await screen.findByText(/A newer upload already updated/)
    expect(h.record).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Try the rest again' })).toBeNull()
    expect(screen.getByText('Dates changed: 1')).toBeTruthy()
    expect(screen.getByText('Dates not confirmed yet: 1')).toBeTruthy()
    expect(h.dates.mock.calls[0][0].uploadToken).toBe('token-first')
  })

  it('a sheet with nothing to mark can still update the To check list', async () => {
    const differs = {
      reason: 'expiry_differs', docKey: 'nbi_clearance', guardCode: 'G-7', name: 'Bravo, Current', employeeId: 'e7', appName: 'Bravo, Current', rowNo: 12,
      sheetExpiry: '2027-03-01', appExpiry: '2027-02-01', passed: '2026-03-10',
    }
    h.preview.mockResolvedValue({ ok: true, data: { toMark: [], already: [], covered: [], skipped: [differs] } })
    h.finish.mockResolvedValue({ ok: true, data: { listed: 1, opened: 1, closed: 0 } })
    pickFile()
    fireEvent.click(await screen.findByRole('button', { name: 'Update the To check list' }))
    await screen.findByText('To check: 1 paper (1 new, 0 settled)')
    expect(h.record).not.toHaveBeenCalled()
  })

  it('a departed guard\'s row whose code now belongs to another person links that person\'s name, not the sheet\'s', async () => {
    const row = {
      docKey: 'nbi_clearance', guardCode: 'G-7', name: 'Alpha, Former', employeeId: 'e7', appName: 'Bravo, Current', rowNo: 12,
      sheetExpiry: null, appExpiry: null, passed: null,
    }
    h.preview.mockResolvedValue({ ok: true, data: { toMark: [], already: [], covered: [], skipped: [{ ...row, reason: 'left_in_sheet' }, { ...row, reason: 'left_in_app' }] } })
    render(<OriginalsImportCard />)
    const file = Object.assign(new File(['x'], 'tracker.xlsx'), { arrayBuffer: async () => new ArrayBuffer(1) })
    fireEvent.change(screen.getByLabelText('Tracker sheet (.xlsx)'), { target: { files: [file] } })
    await screen.findByText('Skipped: 2')
    const links = Array.from(document.querySelectorAll('a[target="_blank"]'))
    expect(links.map((a) => a.textContent)).toEqual(Array(2).fill('Bravo, Current(opens in a new tab)'))
    expect(screen.getAllByText('Alpha, Former')).toHaveLength(2)
  })
})
