import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const toastMock = vi.hoisted(() => ({ error: vi.fn(), message: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastMock }))

import { openSignedUrl } from '../new-tab-fallback'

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
