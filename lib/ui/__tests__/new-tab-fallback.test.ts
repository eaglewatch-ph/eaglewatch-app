import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const toastMock = vi.hoisted(() => ({ error: vi.fn(), message: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastMock }))

import { downloadSignedUrl, openPendingTab, openSignedUrl } from '../new-tab-fallback'

describe('openSignedUrl', () => {
  const open = vi.fn()
  const assign = vi.fn()
  beforeEach(() => {
    assign.mockReset()
    toastMock.error.mockReset()
    toastMock.message.mockReset()
    open.mockReset()
    vi.stubGlobal('window', { open, location: { assign } })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('a blocked pop-up (window.open returns null) shows an "Open letter" link that opens the letter on click', () => {
    // The signed URL arrives after an await, so the browser may refuse the tab: without this the click did nothing at all.
    open.mockReturnValueOnce(null)
    openSignedUrl('https://files.example/letter.pdf', 'Could not retrieve the letter. Try again.', 'letter')
    expect(toastMock.message).toHaveBeenCalledTimes(1)
    const action = toastMock.message.mock.calls[0][1].action
    expect(action.label).toBe('Open letter')
    open.mockReturnValueOnce({})
    action.onClick()
    expect(open).toHaveBeenLastCalledWith('https://files.example/letter.pdf', '_blank')
    expect(assign).not.toHaveBeenCalled()
  })

  it('when the toast button click is refused too, the letter opens in this tab instead of nothing happening', () => {
    // A browser or in-app webview that blocks even user-initiated tabs left the officer with a button that did nothing.
    open.mockReturnValue(null)
    openSignedUrl('https://files.example/letter.pdf', 'Could not retrieve the letter. Try again.', 'letter')
    toastMock.message.mock.calls[0][1].action.onClick()
    expect(assign).toHaveBeenCalledWith('https://files.example/letter.pdf')
  })

  it('an opened tab shows no message', () => {
    open.mockReturnValueOnce({})
    expect(openSignedUrl('https://files.example/letter.pdf', 'Could not retrieve the letter. Try again.', 'letter')).toBe(true)
    expect(toastMock.message).not.toHaveBeenCalled()
    expect(toastMock.error).not.toHaveBeenCalled()
  })

  it('an empty URL read shows the failure text and opens nothing', () => {
    expect(openSignedUrl(null, 'Could not retrieve the letter. Try again.', 'letter')).toBe(false)
    expect(toastMock.error).toHaveBeenCalledWith('Could not retrieve the letter. Try again.')
    expect(open).not.toHaveBeenCalled()
  })
})

describe('openPendingTab', () => {
  const open = vi.fn()
  const assign = vi.fn()
  beforeEach(() => {
    assign.mockReset()
    toastMock.error.mockReset()
    toastMock.message.mockReset()
    open.mockReset()
    vi.stubGlobal('window', { open, location: { assign } })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('opens the blank tab BEFORE the slow signing call resolves, then points it at the URL', async () => {
    // Opening after the await spends the click's user-activation and the browser drops the tab silently.
    const tab = { closed: false, close: vi.fn(), opener: {} as unknown, location: { href: '' } }
    open.mockReturnValue(tab)
    let resolveUrl!: (u: string) => void
    const signing = new Promise<string>((r) => { resolveUrl = r })
    const pending = openPendingTab()
    expect(open).toHaveBeenCalledTimes(1)
    expect(tab.location.href).toBe('')
    resolveUrl('https://files.example/letter.pdf')
    expect(pending.show(await signing, 'Could not retrieve the letter. Try again.')).toBe(true)
    expect(tab.location.href).toBe('https://files.example/letter.pdf')
    expect(tab.opener).toBeNull()
    pending.cancel() // the finally of every caller: must not close a tab that now shows the file
    expect(tab.close).not.toHaveBeenCalled()
  })

  it('a failed or error-result call closes the blank tab instead of leaving it behind', () => {
    const tab = { closed: false, close: vi.fn(), location: { href: '' } }
    open.mockReturnValue(tab)
    openPendingTab().cancel()
    expect(tab.close).toHaveBeenCalledTimes(1)
  })

  it('an empty URL closes the blank tab and shows the fixed text', () => {
    const tab = { closed: false, close: vi.fn(), location: { href: '' } }
    open.mockReturnValue(tab)
    expect(openPendingTab().show(null, 'Could not retrieve the letter. Try again.')).toBe(false)
    expect(tab.close).toHaveBeenCalledTimes(1)
    expect(toastMock.error).toHaveBeenCalledWith('Could not retrieve the letter. Try again.')
  })

  it('a blank tab the browser refused falls back to the "Open letter" link instead of doing nothing', () => {
    open.mockReturnValue(null)
    const pending = openPendingTab()
    expect(pending.show('https://files.example/letter.pdf', 'Could not retrieve the letter. Try again.')).toBe(false)
    expect(toastMock.message.mock.calls[0][1].action.label).toBe('Open letter')
    expect(() => pending.cancel()).not.toThrow()
  })
})

describe('downloadSignedUrl', () => {
  const open = vi.fn()
  const assign = vi.fn()
  beforeEach(() => {
    assign.mockReset()
    toastMock.error.mockReset()
    open.mockReset()
    vi.stubGlobal('window', { open, location: { assign } })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('a spreadsheet download starts in this page and opens no tab, so no blank tab is left behind', () => {
    // Opening a tab for a file the browser downloads (not displays) left an empty tab open next to the download.
    expect(downloadSignedUrl('https://files.example/import.xlsx', 'Could not open the file. Try again.')).toBe(true)
    expect(assign).toHaveBeenCalledWith('https://files.example/import.xlsx')
    expect(open).not.toHaveBeenCalled()
  })

  it('an empty URL read shows the failure text and downloads nothing', () => {
    expect(downloadSignedUrl(null, 'Could not open the file. Try again.')).toBe(false)
    expect(toastMock.error).toHaveBeenCalledWith('Could not open the file. Try again.')
    expect(assign).not.toHaveBeenCalled()
  })
})
