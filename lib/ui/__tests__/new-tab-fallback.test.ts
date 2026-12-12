import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const toastMock = vi.hoisted(() => ({ error: vi.fn(), message: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastMock }))

import { openSignedUrl } from '../new-tab-fallback'

describe('openSignedUrl', () => {
  const open = vi.fn()
  beforeEach(() => {
    toastMock.error.mockReset()
    toastMock.message.mockReset()
    open.mockReset()
    vi.stubGlobal('window', { open })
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
