import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

// recordUploadedDocument no longer revalidatePath — the dialog's onUploaded() (the page's
// router.refresh()) is the ONLY repaint, so it must fire exactly once iff at least one
// file landed, including when a later file's action REJECTS mid-loop (earlier files are
// already stored + recorded) and the dialog must not stay stuck "Uploading…".
const { record, resolvePeriod, upload, remove, breadcrumb } = vi.hoisted(() => ({
  breadcrumb: vi.fn(),
  record: vi.fn(),
  resolvePeriod: vi.fn(),
  upload: vi.fn(),
  remove: vi.fn(),
}))

vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('../actions', () => ({ recordUploadedDocument: record, resolvePeriodForDate: resolvePeriod }))
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ storage: { from: () => ({ upload, remove }) } }),
}))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: (p: { onChange?: (d: { id: string } | null) => void }) => (
    <button type="button" onClick={() => p.onChange?.({ id: 'det-1' })}>pick-detachment</button>
  ),
}))

import UploadDialog from '../UploadDialog'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const PERIOD = { code: 'P-2026-09A', startDate: '2026-09-01', endDate: '2026-09-15' }

function pdf(name: string) { return new File(['x'], name, { type: 'application/pdf' }) }

async function setup(files: File[]) {
  const onUploaded = vi.fn()
  const { container } = render(<UploadDialog open onClose={vi.fn()} onUploaded={onUploaded} />)
  fireEvent.click(screen.getByText('pick-detachment'))
  fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files } })
  // Submit is gated on a resolved period.
  const submit = await screen.findByRole('button', { name: /^Upload( \d+ files)?$/ })
  await waitFor(() => expect(submit).toBeEnabled())
  return { onUploaded, submit }
}

const submitButton = () => screen.getByRole('button', { name: /^Upload( \d+ files)?$/ })
// The summary status exists only once a click has finished (it is cleared when a click starts), and the
// submit button can stay disabled when every row is done — so settle on the status, not the button.
const settled = () => waitFor(() => {
  expect(screen.queryByText('Uploading…', { selector: 'button' })).toBeNull()
  expect(screen.getByRole('status')).toBeTruthy()
})
const FIXED = 'Upload failed — check your connection and try again.'
const MAYBE = 'This upload may already be recorded, so check the archive list first.'

beforeEach(() => {
  // mockReset (not clearAllMocks): clearAllMocks leaves queued *Once values and persistent mockResolvedValue
  // implementations behind, so one test's setup could leak into the next under a shuffled order.
  for (const m of [record, resolvePeriod, upload, remove, breadcrumb]) m.mockReset()
  resolvePeriod.mockResolvedValue({ ok: true, data: { period: PERIOD, batchNumber: 1, hasBatch: true } })
  upload.mockResolvedValue({ error: null })
  remove.mockResolvedValue({ error: null })
})

describe('UploadDialog — one onUploaded per click', () => {
  it('(a) file 1 ok, file 2 record rejects → onUploaded ×1, file 2 failed, submit re-enabled', async () => {
    record.mockResolvedValueOnce({ ok: true, data: { id: 'd1' } }).mockRejectedValueOnce(new Error('network drop'))
    const { onUploaded, submit } = await setup([pdf('one.pdf'), pdf('two.pdf')])
    fireEvent.click(submit)
    await waitFor(() => expect(onUploaded).toHaveBeenCalledTimes(1))
    expect(record).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Upload' })).toBeEnabled())
    expect(screen.queryByText('Uploading…', { selector: 'button' })).toBeNull()
    expect(screen.getByRole('status').textContent).toMatch(/Uploaded 1 of 2; 1 failed: two\.pdf — Upload failed — check your connection and try again\./)
    expect(screen.queryByText(/network drop/)).toBeNull()
    expect(screen.getByRole('status').textContent).not.toMatch(/network drop/)
    expect(screen.getAllByText('Failed').length).toBe(1)
    expect(screen.getAllByText('Done').length).toBe(1)
    // 20 s like the other heavy suites (lib/doc201/pdf/*.test.ts): this is the first test in the file, so under a
    // shuffled order it pays the cold import of the whole dialog graph and the default 5 s was a known flake.
  }, 20000)

  it('(a3) a NEXT_REDIRECT rejection (session expired) is not a failed upload: no action.rejected breadcrumb, no failure sentence', async () => {
    record.mockRejectedValueOnce(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    const { submit } = await setup([pdf('one.pdf')])
    fireEvent.click(submit)
    await waitFor(() => expect(record).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy())
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).not.toMatch(/check your connection/)
  })

  it('(a2) a rejected file does not stop later files from running', async () => {
    record
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ ok: true, data: { id: 'd2' } })
    const { onUploaded, submit } = await setup([pdf('one.pdf'), pdf('two.pdf')])
    fireEvent.click(submit)
    await waitFor(() => expect(onUploaded).toHaveBeenCalledTimes(1))
    expect(record).toHaveBeenCalledTimes(2)
    // A rejection is ambiguous (the insert may have committed) — never delete the object.
    expect(remove).not.toHaveBeenCalled()
  })

  it('(a2b) a rejected record call on the ONLY file: file kept, maybe-recorded message, page still repaints ×1', async () => {
    record.mockRejectedValueOnce(new Error('network drop'))
    const { onUploaded, submit } = await setup([pdf('only.pdf')])
    fireEvent.click(submit)
    await waitFor(() => expect(onUploaded).toHaveBeenCalledTimes(1))
    expect(remove).not.toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toMatch(/only\.pdf — Upload failed — check your connection and try again\. This upload may already be recorded, so check the archive list first\./)
    expect(screen.queryByText(/network drop/)).toBeNull()
    expect(screen.getByRole('status').textContent).not.toMatch(/network drop/)
    expect(screen.getAllByText('Failed').length).toBe(1)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Upload' })).toBeEnabled())
    expect(onUploaded).toHaveBeenCalledTimes(1)
  })

  it('(a2b2) a rejection with no message falls back to the shared failed-call wording', async () => {
    record.mockRejectedValueOnce('boom')
    const { onUploaded, submit } = await setup([pdf('only.pdf')])
    fireEvent.click(submit)
    await waitFor(() => expect(onUploaded).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('status').textContent).toMatch(/only\.pdf — Upload failed — check your connection and try again\. This upload may already be recorded, so check the archive list first\./)
  })

  it('(a2b3) several failures read as sentences: no ".;" run-on between per-file messages', async () => {
    record.mockRejectedValueOnce(new Error('network drop'))
    const bad = new File(['x'], 'a.txt', { type: 'text/plain' })
    const { submit } = await setup([bad, pdf('b.pdf'), pdf('c.pdf')])
    record.mockRejectedValueOnce(new Error('Server said no.'))
    fireEvent.click(submit)
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Uploaded 0 of 3; 3 failed/))
    const text = screen.getByRole('status').textContent ?? ''
    expect(text).not.toMatch(/[.!?];/)
    expect(text).toContain(`b.pdf — ${FIXED} ${MAYBE} c.pdf — ${FIXED} ${MAYBE}`)
    expect(text).not.toMatch(/network drop|Server said no/)
    expect(screen.queryByText(/network drop|Server said no/)).toBeNull()
  })

  it('(a2c) a definite { ok:false } refusal still removes the orphan and does not repaint', async () => {
    record.mockResolvedValueOnce({ ok: false, error: 'Missing required fields.' })
    const { onUploaded, submit } = await setup([pdf('only.pdf')])
    fireEvent.click(submit)
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Missing required fields/))
    expect(remove).toHaveBeenCalledTimes(1)
    expect(onUploaded).not.toHaveBeenCalled()
  })

  it('(a3) a storage upload that rejects is caught per file too', async () => {
    upload.mockRejectedValueOnce(new Error('socket hang up')).mockResolvedValueOnce({ error: null })
    record.mockResolvedValue({ ok: true, data: { id: 'd' } })
    const { onUploaded, submit } = await setup([pdf('one.pdf'), pdf('two.pdf')])
    fireEvent.click(submit)
    await waitFor(() => expect(onUploaded).toHaveBeenCalledTimes(1))
    expect(record).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Upload' })).toBeEnabled())
  })

  it('(b) both ok → onUploaded ×1', async () => {
    record.mockResolvedValue({ ok: true, data: { id: 'd' } })
    const { onUploaded, submit } = await setup([pdf('one.pdf'), pdf('two.pdf')])
    fireEvent.click(submit)
    await waitFor(() => expect(onUploaded).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Uploaded 2 of 2\./))
    expect(onUploaded).toHaveBeenCalledTimes(1)
  })

  it('(c) all fail validation → onUploaded ×0', async () => {
    const bad = (n: string) => new File(['x'], n, { type: 'text/plain' })
    const { onUploaded, submit } = await setup([bad('a.txt'), bad('b.txt')])
    fireEvent.click(submit)
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Uploaded 0 of 2; 2 failed/))
    expect(onUploaded).not.toHaveBeenCalled()
    expect(record).not.toHaveBeenCalled()
  })

  it('(d) every storage upload rejects (nothing stored) → onUploaded ×0 and the dialog is released', async () => {
    upload.mockRejectedValue(new Error('down'))
    const { onUploaded, submit } = await setup([pdf('one.pdf'), pdf('two.pdf')])
    fireEvent.click(submit)
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Uploaded 0 of 2; 2 failed/))
    expect(onUploaded).not.toHaveBeenCalled()
    expect(record).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: /^Upload( \d+ files)?$/ })).toBeEnabled())
  })

  it('(e) retry after a lost record response: same key, same csid, "already exists" counts as stored → done, ONE record', async () => {
    record.mockRejectedValueOnce(new Error('network drop')).mockResolvedValueOnce({ ok: true, data: { id: 'doc-1' } })
    upload.mockResolvedValueOnce({ error: null })
      .mockResolvedValueOnce({ error: { message: 'The resource already exists', statusCode: '409' } })
    await setup([pdf('a.pdf')])
    fireEvent.click(submitButton()); await settled()
    fireEvent.click(submitButton()); await settled()
    const [k1, k2] = upload.mock.calls.map((c) => c[0])
    expect(k1).toBe(k2)
    const [r1, r2] = record.mock.calls.map((c) => c[0])
    expect(r1.clientSubmissionId).toBe(r2.clientSubmissionId)
    expect(r1.clientSubmissionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(k1).toContain(r1.clientSubmissionId)
    expect(r1.filePath).toBe(k1)
    expect(record).toHaveBeenCalledTimes(2)
    expect(remove).not.toHaveBeenCalled()
    expect(await screen.findByText(/Uploaded 1 of 1/)).toBeTruthy()
    expect(screen.getAllByText('Done').length).toBe(1)
  })

  it('(f) maybe-recorded row, then a retry whose upload SUCCEEDS (object was gone) and a definite refusal: the object is NOT removed', async () => {
    // uploadedNow is true on the retry, so only the maybeRecorded guard protects the object here.
    record.mockRejectedValueOnce(new Error('network drop')).mockResolvedValueOnce({ ok: false, error: 'limited' })
    upload.mockResolvedValueOnce({ error: null }).mockResolvedValueOnce({ error: null })
    await setup([pdf('a.pdf')])
    fireEvent.click(submitButton()); await settled()
    fireEvent.click(submitButton()); await settled()
    expect(record).toHaveBeenCalledTimes(2)
    expect(remove).not.toHaveBeenCalled()
    // The retry's definite refusal must keep the warning: the FIRST attempt may have recorded the row.
    expect(screen.getByRole('status').textContent).toContain(`a.pdf — limited. ${MAYBE}`)
  })

  it('(f3) a row that was never maybe-recorded shows a definite refusal as-is, and its object is removed', async () => {
    record.mockResolvedValueOnce({ ok: false, error: 'limited' })
    await setup([pdf('a.pdf')])
    fireEvent.click(submitButton()); await settled()
    expect(remove).toHaveBeenCalledTimes(1)
    const text = screen.getByRole('status').textContent ?? ''
    expect(text).toContain('a.pdf — limited.')
    expect(text).not.toContain(MAYBE)
  })

  it('(f2) a RETURNED mayExist on the first attempt: object kept, maybe-recorded message, repaint; the retry then records once', async () => {
    record.mockResolvedValueOnce({ ok: false, error: FIXED, mayExist: true })
      .mockResolvedValueOnce({ ok: true, data: { id: 'doc-1' } })
    upload.mockResolvedValueOnce({ error: null })
      .mockResolvedValueOnce({ error: { message: 'The resource already exists', statusCode: '409' } })
    const { onUploaded } = await setup([pdf('a.pdf')])
    fireEvent.click(submitButton()); await settled()
    expect(remove).not.toHaveBeenCalled()
    // The summary line carries the exact per-file text (its own sentence, then the maybe-recorded warning).
    expect(screen.getByRole('status').textContent).toBe(`Uploaded 0 of 1; 1 failed: a.pdf — ${FIXED} ${MAYBE}`)
    expect(onUploaded).toHaveBeenCalledTimes(1)
    fireEvent.click(submitButton()); await settled()
    expect(record).toHaveBeenCalledTimes(2)
    expect(record.mock.calls[0][0].clientSubmissionId).toBe(record.mock.calls[1][0].clientSubmissionId)
    expect(remove).not.toHaveBeenCalled()
  })

  it('(f4) a returned mayExist whose text has no final period still reads as two sentences (summary and row)', async () => {
    record.mockResolvedValueOnce({ ok: false, error: 'Lookup failed', mayExist: true })
    await setup([pdf('a.pdf')])
    fireEvent.click(submitButton()); await settled()
    expect(screen.getByRole('status').textContent).toBe(`Uploaded 0 of 1; 1 failed: a.pdf — Lookup failed. ${MAYBE}`)
    // The row line shows the same sentence pair (after its size / state prefix).
    expect(screen.getByText((t) => t.endsWith(` · Lookup failed. ${MAYBE}`))).toBeTruthy()
  })

  it('(g) a storage error with an empty message falls back to "Upload failed."', async () => {
    upload.mockResolvedValueOnce({ error: { message: '' } })
    await setup([pdf('a.pdf')])
    fireEvent.click(submitButton()); await settled()
    expect(screen.getByRole('status').textContent).toMatch(/a\.pdf — Upload failed\./)
    expect(record).not.toHaveBeenCalled()
  })

  it('(h) two files get two different csids, each inside its own key', async () => {
    record.mockResolvedValueOnce({ ok: true, data: { id: 'x' } }).mockResolvedValueOnce({ ok: true, data: { id: 'y' } })
    await setup([pdf('a.pdf'), pdf('b.pdf')])
    fireEvent.click(submitButton()); await settled()
    const ids = record.mock.calls.map((c) => c[0].clientSubmissionId)
    expect(new Set(ids).size).toBe(2)
    record.mock.calls.forEach((c) => expect(c[0].filePath).toContain(c[0].clientSubmissionId))
  })

  it('(i) file 1 ok, file 2 rejects signed-out → SIGNED_OUT_NOTE shown, no batch-end refresh (it would go to /login)', async () => {
    record.mockResolvedValueOnce({ ok: true, data: { id: 'd1' } }).mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    const { onUploaded, submit } = await setup([pdf('one.pdf'), pdf('two.pdf')])
    fireEvent.click(submit); await settled()
    expect(record).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('status').textContent).toContain(SIGNED_OUT_NOTE)
    expect(screen.getByRole('status').textContent).not.toMatch(/may already be recorded/)
    expect(onUploaded).not.toHaveBeenCalled()
  })
})
