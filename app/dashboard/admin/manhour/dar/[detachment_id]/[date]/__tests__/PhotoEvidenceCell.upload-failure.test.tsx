import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'

const uploadDARPhoto = vi.fn()
vi.mock('../photo-actions', () => ({ uploadDARPhoto: (...a: unknown[]) => uploadDARPhoto(...a) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const picked = vi.hoisted(() => ({ names: ['p.jpg'] }))
// The cell renders the REAL PhotoInput (so the native inputs' `multiple` / `disabled` are checked); the extra button
// stands in for a camera / file picker and hands the cell the files named in `picked` (one by default).
vi.mock('@/components/reports/PhotoInput', async () => {
  const actual = await vi.importActual<typeof import('@/components/reports/PhotoInput')>('@/components/reports/PhotoInput')
  const Real = actual.default
  return {
    default: (props: React.ComponentProps<typeof Real>) => {
      const files = picked.names.map(n => {
        const f = new File(['x'], n, { type: 'image/jpeg' })
        Object.defineProperty(f, 'arrayBuffer', { value: async () => new ArrayBuffer(1) })
        return f
      })
      return (
        <>
          <Real {...props} />
          <button type="button" onClick={() => props.onFilesSelected?.(files)}>pick photo</button>
        </>
      )
    },
  }
})
const compress = vi.hoisted(() => ({ release: null as null | (() => void) }))
// Compression is held pending until the test releases it, to show the picker is locked while "Optimizing photo…" runs.
vi.mock('@/lib/compress-image', () => ({
  compressImage: (f: File) => new Promise<File>(r => { compress.release = () => r(f) }),
}))
vi.mock('@/components/PhotoLightbox', () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }))

import { PhotoEvidenceCell } from '../PhotoEvidenceCell'

const UPLOAD_REJECTED = 'Upload failed — check your connection and try again. It may already be uploaded.'
const onUpdate = vi.fn()
const renderCell = () => render(<PhotoEvidenceCell darEntryId="e1" photoUrls={['https://x/a.jpg']} onUpdate={onUpdate} />)
const pick = () => fireEvent.click(screen.getByRole('button', { name: 'pick photo' }))

beforeEach(() => { uploadDARPhoto.mockResolvedValue({ url: 'https://x/b.jpg' }) })
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); picked.names = ['p.jpg'] })

describe('PhotoEvidenceCell multi-file batch', () => {
  const INITIAL = ['https://x/a.jpg']
  const lastUpdate = () => onUpdate.mock.calls[onUpdate.mock.calls.length - 1][0]
  const byName = ({ filename }: { filename: string }) => ({ url: `https://x/${filename}` })

  it('keeps every uploaded url: the final update has all 3 appended to the initial ones (not just the last)', async () => {
    picked.names = ['1.jpg', '2.jpg', '3.jpg']
    uploadDARPhoto.mockImplementation(async (a: { filename: string }) => byName(a))
    renderCell()
    pick()
    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(3))
    expect(lastUpdate()).toEqual([...INITIAL, 'https://x/1.jpg', 'https://x/2.jpg', 'https://x/3.jpg'])
  })

  it('a rejected 2nd upload keeps the 1st url (the server already saved it) and uploads no 3rd', async () => {
    picked.names = ['1.jpg', '2.jpg', '3.jpg']
    uploadDARPhoto.mockImplementation(async (a: { filename: string }) => {
      if (a.filename === '2.jpg') throw new Error('network')
      return byName(a)
    })
    renderCell()
    pick()
    await screen.findByText(UPLOAD_REJECTED)
    expect(lastUpdate()).toEqual([...INITIAL, 'https://x/1.jpg'])
    expect(uploadDARPhoto).toHaveBeenCalledTimes(2)
  })
})

describe('PhotoEvidenceCell picker', () => {
  const fileInputs = (c: HTMLElement) => Array.from(c.querySelectorAll<HTMLInputElement>('input[type="file"]'))

  it('both native file inputs accept several photos (one pick can carry the whole batch)', () => {
    const { container } = renderCell()
    const inputs = fileInputs(container)
    expect(inputs).toHaveLength(2)
    for (const i of inputs) expect(i.multiple).toBe(true)
  })

  it('the picker is disabled while an upload runs (a 2nd pick would restart from stale urls) and re-enabled after', async () => {
    let release!: (v: { url: string }) => void
    uploadDARPhoto.mockImplementation(() => new Promise(r => { release = r }))
    const { container } = renderCell()
    pick()
    await waitFor(() => expect(screen.getByText('uploading…')).toBeInTheDocument())
    for (const i of fileInputs(container)) expect(i).toBeDisabled()
    expect(screen.getByRole('button', { name: /camera not opening/i })).toBeDisabled()
    release({ url: 'https://x/b.jpg' })
    await waitFor(() => expect(screen.queryByText('uploading…')).toBeNull())
    for (const i of fileInputs(container)) expect(i).toBeEnabled()
    expect(screen.getByRole('button', { name: /camera not opening/i })).toBeEnabled()
  })
})

describe('PhotoEvidenceCell picker during compression', () => {
  const fileInputs = (c: HTMLElement) => Array.from(c.querySelectorAll<HTMLInputElement>('input[type="file"]'))

  it('a 2nd pick is blocked while the 1st is still being optimized, and stays blocked through the upload', async () => {
    // jsdom has no DataTransfer; PhotoInput copies the compressed files into the main input with it.
    vi.stubGlobal('DataTransfer', class { items = { add: () => {} }; files = [] as File[] })
    let release!: (v: { url: string }) => void
    uploadDARPhoto.mockImplementation(() => new Promise(r => { release = r }))
    const { container } = renderCell()
    const [main] = fileInputs(container)
    const f = new File(['x'], 'n.jpg', { type: 'image/jpeg' })
    Object.defineProperty(f, 'arrayBuffer', { value: async () => new ArrayBuffer(1) })
    fireEvent.change(main, { target: { files: [f] } })
    await screen.findByText(/optimiz/i)
    // compression still running: the cell is not yet "uploading", but nothing may accept another pick
    expect(screen.queryByText('uploading…')).toBeNull()
    for (const i of fileInputs(container)) expect(i).toBeDisabled()
    expect(screen.getByRole('button', { name: /camera not opening/i })).toBeDisabled()
    compress.release!()
    await waitFor(() => expect(screen.getByText('uploading…')).toBeInTheDocument())
    for (const i of fileInputs(container)) expect(i).toBeDisabled()
    expect(screen.getByRole('button', { name: /camera not opening/i })).toBeDisabled()
    release({ url: 'https://x/b.jpg' })
    await waitFor(() => expect(screen.queryByText('uploading…')).toBeNull())
    for (const i of fileInputs(container)) expect(i).toBeEnabled()
    expect(screen.getByRole('button', { name: /camera not opening/i })).toBeEnabled()
  })
})

describe('PhotoEvidenceCell upload failure', () => {
  it('a rejected upload shows the fixed sentence (never the caught text), records it and offers a manual reload', async () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    uploadDARPhoto.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderCell()
    pick()
    expect(await screen.findByText(UPLOAD_REJECTED)).toBeInTheDocument()
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'dar:upload-photo')
    expect(onUpdate).not.toHaveBeenCalled() // nothing is shown as saved on a rejected call
    // the thumbnails live in DARForm's local rows, so the truth needs a reload: offered, never automatic
    expect(reload).not.toHaveBeenCalled()
    const reloadBtn = screen.getByRole('button', { name: /^Reload to check.*unsaved changes are lost/ })
    expect(reloadBtn).toHaveAttribute('title', expect.stringMatching(/unsaved changes.*lost/))
    fireEvent.click(reloadBtn)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('a signed-out rejection shows the signed-out note and offers no reload (it would be redirected to /login)', async () => {
    uploadDARPhoto.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    renderCell()
    pick()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeInTheDocument()
    expect(screen.queryByText(UPLOAD_REJECTED)).toBeNull()
    expect(screen.queryByRole('button', { name: /^Reload to check/ })).toBeNull()
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('a retry clears the sentence and the reload offer', async () => {
    uploadDARPhoto.mockRejectedValueOnce(new Error('network'))
    renderCell()
    pick()
    expect(await screen.findByText(UPLOAD_REJECTED)).toBeInTheDocument()
    pick()
    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(['https://x/a.jpg', 'https://x/b.jpg']))
    expect(screen.queryByText(UPLOAD_REJECTED)).toBeNull()
    expect(screen.queryByRole('button', { name: /^Reload to check.*unsaved changes are lost/ })).toBeNull()
  })

  it('a returned { error } is still shown as is (no reload offer)', async () => {
    uploadDARPhoto.mockResolvedValueOnce({ error: 'Rate limit reached' })
    renderCell()
    pick()
    expect(await screen.findByText('Rate limit reached')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Reload to check.*unsaved changes are lost/ })).toBeNull()
  })

  it('a NEXT_REDIRECT rejection shows nothing', async () => {
    uploadDARPhoto.mockRejectedValueOnce(nextRedirect())
    renderCell()
    pick()
    await waitFor(() => expect(uploadDARPhoto).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(UPLOAD_REJECTED)).toBeNull()
    expect(breadcrumb).not.toHaveBeenCalled()
  })
})
