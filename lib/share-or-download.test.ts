/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { shareOrDownload, download } from './share-or-download'

// jsdom doesn't implement URL.createObjectURL / URL.revokeObjectURL — stub globally once.
vi.stubGlobal('URL', {
  createObjectURL: vi.fn(() => 'blob:x'),
  revokeObjectURL: vi.fn(),
})

// Spy on the anchor's click so we can detect the download path.
vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

beforeEach(() => {
  vi.mocked(URL.createObjectURL).mockClear()
  vi.mocked(URL.revokeObjectURL).mockClear()
  vi.mocked(HTMLAnchorElement.prototype.click).mockClear()
})

function makeBlob(content = 'hello', type = 'application/pdf') {
  return new Blob([content], { type })
}

// ---------------------------------------------------------------------------
// 1. canShare returns true → share is called, anchor download NOT taken
// ---------------------------------------------------------------------------
describe('shareOrDownload – canShare = true', () => {
  it('calls navigator.share with the file and does NOT trigger anchor download', async () => {
    const shareFn = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', {
      canShare: (_opts: unknown) => true,
      share: shareFn,
    })

    const blob = makeBlob()
    await shareOrDownload({ blob, filename: 'test.pdf', title: 'My PDF' })

    expect(shareFn).toHaveBeenCalledOnce()
    const callArg = shareFn.mock.calls[0][0] as { files: File[]; title: string }
    expect(callArg.files).toHaveLength(1)
    expect(callArg.files[0].name).toBe('test.pdf')
    expect(callArg.title).toBe('My PDF')

    // Anchor download path NOT taken: createObjectURL not called
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 2. canShare returns false → falls back to download
// ---------------------------------------------------------------------------
describe('shareOrDownload – canShare = false', () => {
  it('does NOT call navigator.share and falls back to anchor download', async () => {
    const shareFn = vi.fn()
    vi.stubGlobal('navigator', {
      canShare: (_opts: unknown) => false,
      share: shareFn,
    })

    const blob = makeBlob()
    await shareOrDownload({ blob, filename: 'test.pdf' })

    expect(shareFn).not.toHaveBeenCalled()
    expect(URL.createObjectURL).toHaveBeenCalledOnce()
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce()
  })
})

// ---------------------------------------------------------------------------
// 3. navigator.canShare absent entirely → download path
// ---------------------------------------------------------------------------
describe('shareOrDownload – no canShare API', () => {
  it('falls back to anchor download when canShare is absent', async () => {
    vi.stubGlobal('navigator', {})   // no canShare, no share

    const blob = makeBlob()
    await shareOrDownload({ blob, filename: 'doc.pdf' })

    expect(URL.createObjectURL).toHaveBeenCalledOnce()
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce()
  })
})

// ---------------------------------------------------------------------------
// 4. navigator.share rejects (user cancels) → falls back to download, no throw
// ---------------------------------------------------------------------------
describe('shareOrDownload – share rejects', () => {
  it('falls back to anchor download when share rejects (e.g. user cancel)', async () => {
    const shareFn = vi.fn().mockRejectedValue(new DOMException('AbortError', 'AbortError'))
    vi.stubGlobal('navigator', {
      canShare: (_opts: unknown) => true,
      share: shareFn,
    })

    const blob = makeBlob()
    // Must not throw
    await expect(shareOrDownload({ blob, filename: 'report.pdf' })).resolves.toBeUndefined()

    // After the share rejection, falls through to download
    expect(URL.createObjectURL).toHaveBeenCalledOnce()
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce()
  })
})

// ---------------------------------------------------------------------------
// 5. download() helper directly: creates anchor, sets href + download, clicks
// ---------------------------------------------------------------------------
describe('download helper', () => {
  it('sets href and download attribute, then clicks', () => {
    // Track which anchor was created to verify its attributes
    const appendSpy = vi.spyOn(document.body, 'appendChild')

    const blob = makeBlob('csv data', 'text/csv')
    download(blob, 'export.csv')

    expect(URL.createObjectURL).toHaveBeenCalledWith(blob)
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce()
    // Check the anchor had the right download attribute
    const anchor = appendSpy.mock.calls[0]?.[0] as HTMLAnchorElement | undefined
    if (anchor instanceof HTMLAnchorElement) {
      expect(anchor.download).toBe('export.csv')
      expect(anchor.href).toContain('blob:x')
    }
    appendSpy.mockRestore()
  })
})
