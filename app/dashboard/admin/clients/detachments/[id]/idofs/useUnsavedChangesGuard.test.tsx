// app/dashboard/admin/clients/detachments/[id]/idofs/useUnsavedChangesGuard.test.tsx
//
// The unsaved-changes guard in isolation: jsdom for the document/window, spied
// history (pushState / go) so the Back state machine can be driven by hand with
// synthetic popstate events.
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useUnsavedChangesGuard } from './useUnsavedChangesGuard'

const navigate = vi.fn()
const replace = vi.fn()
const FALLBACK = '/dashboard/admin/clients/detachments/d1'
let pushState: ReturnType<typeof vi.spyOn>
let go: ReturnType<typeof vi.spyOn>
let anchors: HTMLAnchorElement[] = []

function setup(dirty: boolean) {
  const utils = renderHook(({ dirty }) => useUnsavedChangesGuard({ dirty, navigate, replace, fallbackHref: FALLBACK }), { initialProps: { dirty } })
  return { ...utils, setDirty: (d: boolean) => utils.rerender({ dirty: d }) }
}

function link(href: string, attrs: Record<string, string> = {}) {
  const a = document.createElement('a')
  a.setAttribute('href', href)
  for (const [k, v] of Object.entries(attrs)) a.setAttribute(k, v)
  a.textContent = 'link'
  document.body.appendChild(a)
  anchors.push(a)
  return a
}

/**
 * Dispatches a click. `guardPrevented` = the guard stopped the click (default prevented AND propagation
 * cut), so it never reached the bubble phase where Next's <Link> handler would run.
 */
async function click(a: HTMLElement, init: MouseEventInit = {}) {
  const reached = { v: false }
  // jsdom would try to "navigate" on an unprevented anchor click; swallow it so tests stay quiet.
  const bubble = (e: Event) => { reached.v = true; e.preventDefault() }
  document.body.addEventListener('click', bubble)
  const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init })
  await act(async () => { a.dispatchEvent(ev) })
  document.body.removeEventListener('click', bubble)
  return { guardPrevented: ev.defaultPrevented && !reached.v }
}

async function back() { await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')) }) }
/** A fragment navigation pushes an entry with null state and fires popstate. */
async function fragmentNav(hash: string) {
  window.history.pushState(null, '', `/dashboard/form${hash}`)
  await act(async () => { window.dispatchEvent(new PopStateEvent('popstate', { state: null })) })
}

function beforeUnload() {
  const ev = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(ev)
  return ev.defaultPrevented
}

beforeEach(() => {
  navigate.mockReset()
  replace.mockReset()
  window.history.replaceState({ __NA: true, tree: ['x'] }, '', '/dashboard/form')
  pushState = vi.spyOn(window.history, 'pushState')
  go = vi.spyOn(window.history, 'go').mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  anchors.forEach((a) => a.remove())
  anchors = []
  vi.restoreAllMocks()
})

describe('useUnsavedChangesGuard — beforeunload', () => {
  it('is only active while dirty', () => {
    const { setDirty } = setup(false)
    expect(beforeUnload()).toBe(false)
    setDirty(true)
    expect(beforeUnload()).toBe(true)
  })

  it('is ignored once the user chose to leave', async () => {
    const { result } = setup(true)
    await click(link('/elsewhere'))
    await act(async () => { result.current.discard() })
    expect(beforeUnload()).toBe(false)
  })

  it('is removed on unmount', () => {
    const { unmount } = setup(true)
    unmount()
    expect(beforeUnload()).toBe(false)
  })
})

describe('useUnsavedChangesGuard — link clicks', () => {
  it('opens the prompt and blocks the click while dirty; Discard navigates to the href', async () => {
    const { result } = setup(true)
    const { guardPrevented } = await click(link('/dashboard/admin/clients?x=1#top'))
    expect(guardPrevented).toBe(true)
    expect(result.current.promptOpen).toBe(true)
    expect(navigate).not.toHaveBeenCalled()
    await act(async () => { result.current.discard() })
    expect(replace).toHaveBeenCalledWith('/dashboard/admin/clients?x=1#top') // replaces the guard entry (#1609)
    expect(navigate).not.toHaveBeenCalled()
    expect(result.current.promptOpen).toBe(false)
  })

  it('Stay closes the prompt, keeps you on the form and stays armed', async () => {
    const { result } = setup(true)
    await click(link('/elsewhere'))
    await act(async () => { result.current.onPromptOpenChange(false) })
    expect(result.current.promptOpen).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
    await click(link('/elsewhere'))
    expect(result.current.promptOpen).toBe(true)
  })

  it.each([
    ['meta', { metaKey: true }],
    ['ctrl', { ctrlKey: true }],
    ['shift', { shiftKey: true }],
    ['alt', { altKey: true }],
    ['middle button', { button: 1 }],
  ])('lets a %s click through', async (_n, init) => {
    const { result } = setup(true)
    expect((await click(link('/elsewhere'), init)).guardPrevented).toBe(false)
    expect(result.current.promptOpen).toBe(false)
  })

  it('lets target=_blank, download, hash-only and cross-origin links through', async () => {
    const { result } = setup(true)
    for (const a of [
      link('/elsewhere', { target: '_blank' }),
      link('/file.pdf', { download: '' }),
      link('#section'),
      link('/dashboard/form#section'),
      link('https://example.org/page'),
    ]) {
      expect((await click(a)).guardPrevented).toBe(false)
    }
    expect(result.current.promptOpen).toBe(false)
  })

  it('treats a click on an element inside the link as a link click', async () => {
    const { result } = setup(true)
    const a = link('/elsewhere')
    const span = document.createElement('span')
    a.appendChild(span)
    expect((await click(span)).guardPrevented).toBe(true)
    expect(result.current.promptOpen).toBe(true)
  })

  it('passes clicks through when clean', async () => {
    const { result } = setup(false)
    expect((await click(link('/elsewhere'))).guardPrevented).toBe(false)
    expect(result.current.promptOpen).toBe(false)
  })
})

describe('useUnsavedChangesGuard — Back', () => {
  it('does no history surgery while clean', () => {
    setup(false)
    expect(pushState).not.toHaveBeenCalled()
  })

  it('arms with ONE guard entry that copies history.state at the same URL', () => {
    setup(true)
    expect(pushState).toHaveBeenCalledTimes(1)
    expect(pushState).toHaveBeenCalledWith({ __NA: true, tree: ['x'] }, '', window.location.href)
  })

  it('a single Back re-pushes the guard and opens the prompt', async () => {
    const { result } = setup(true)
    pushState.mockClear()
    await back()
    expect(pushState).toHaveBeenCalledTimes(1)
    expect(result.current.promptOpen).toBe(true)
    expect(go).not.toHaveBeenCalled()
  })

  it('repeated Back while the prompt is open re-pushes the guard and keeps one dialog', async () => {
    const { result } = setup(true)
    pushState.mockClear()
    await back(); await back(); await back()
    expect(pushState).toHaveBeenCalledTimes(3)
    expect(result.current.promptOpen).toBe(true)
    await act(async () => { result.current.onPromptOpenChange(false) }) // ONE Stay closes it for good
    expect(result.current.promptOpen).toBe(false)
  })

  it('Back then Stay: dialog closes and the guard still works', async () => {
    const { result } = setup(true)
    await back()
    await act(async () => { result.current.onPromptOpenChange(false) })
    expect(result.current.promptOpen).toBe(false)
    expect(go).not.toHaveBeenCalled()
    await back()
    expect(result.current.promptOpen).toBe(true)
  })

  it('Back then Discard goes back two entries and ignores further events', async () => {
    const { result } = setup(true)
    await back()
    pushState.mockClear()
    await act(async () => { result.current.discard() })
    expect(go).toHaveBeenCalledWith(-2)
    expect(result.current.promptOpen).toBe(false)
    await back() // the traversal's own popstate
    expect(pushState).not.toHaveBeenCalled()
    expect(result.current.promptOpen).toBe(false)
  })

  it('removes its listeners on unmount', async () => {
    const { unmount, result } = setup(true)
    unmount()
    pushState.mockClear()
    await back()
    expect(pushState).not.toHaveBeenCalled()
    expect(result.current.promptOpen).toBe(false)
  })
})

describe('useUnsavedChangesGuard — Discard that cannot leave (review round 1)', () => {
  afterEach(() => { vi.useRealTimers() })

  it('fresh-tab Back + Discard (go(-2) is a no-op) lands on the fallback instead of staying unprotected', async () => {
    vi.useFakeTimers()
    const { result } = setup(true)
    await back()
    await act(async () => { result.current.discard() })
    expect(go).toHaveBeenCalledWith(-2)
    expect(navigate).not.toHaveBeenCalled()
    await act(async () => { vi.advanceTimersByTime(400) }) // no popstate ever came
    expect(navigate).toHaveBeenCalledWith(FALLBACK)
  })

  it('does not touch the fallback when the traversal leaves the form', async () => {
    vi.useFakeTimers()
    const { result } = setup(true)
    await back()
    await act(async () => { result.current.discard() })
    window.history.replaceState({ __NA: true }, '', '/dashboard/elsewhere')
    await back() // the traversal's own popstate, now at another URL
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(navigate).not.toHaveBeenCalled()
  })

  it('no fallback when the user returns to the form URL after the traversal already left it', async () => {
    vi.useFakeTimers()
    const { result } = setup(true)
    await back()
    await act(async () => { result.current.discard() })
    window.history.replaceState({ __NA: true }, '', '/dashboard/elsewhere')
    await back() // the traversal landed on another page
    await act(async () => { vi.advanceTimersByTime(100) })
    window.history.pushState({ __NA: true }, '', '/dashboard/form') // back on the form before the timer fires
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(navigate).not.toHaveBeenCalled()
  })

  it('a traversal that lands back on the form URL falls back to the safe destination', async () => {
    vi.useFakeTimers()
    const { result } = setup(true)
    await back()
    await act(async () => { result.current.discard() })
    await back() // popstate, but still /dashboard/form
    await act(async () => { vi.advanceTimersByTime(400) })
    expect(navigate).toHaveBeenCalledWith(FALLBACK)
  })

  it('no fallback fires after unmount', async () => {
    vi.useFakeTimers()
    const { result, unmount } = setup(true)
    await back()
    await act(async () => { result.current.discard() })
    unmount()
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(navigate).not.toHaveBeenCalled()
  })

  it('a link Discard to the current route stays armed instead of leaving protection off', async () => {
    const { result } = setup(true)
    await click(link('/dashboard/form'))
    expect(result.current.promptOpen).toBe(true)
    await act(async () => { result.current.discard() })
    expect(navigate).not.toHaveBeenCalled()
    expect(result.current.promptOpen).toBe(false)
    expect(beforeUnload()).toBe(true)
    expect((await click(link('/elsewhere'))).guardPrevented).toBe(true)
    await act(async () => { result.current.onPromptOpenChange(false) })
    await back()
    expect(result.current.promptOpen).toBe(true)
  })
})

describe('useUnsavedChangesGuard — still-mounted dirty form shown again after Discard (R3-F1)', () => {
  afterEach(() => { vi.useRealTimers() })

  /** Back + Discard, then the traversal lands off the form (the form instance stays mounted). */
  async function backDiscardOffRoute(result: { current: ReturnType<typeof useUnsavedChangesGuard> }) {
    await back()
    await act(async () => { result.current.discard() })
    window.history.replaceState({ __NA: true }, '', '/dashboard/elsewhere')
    await back()
  }
  async function returnToForm() {
    window.history.replaceState({ __NA: true, tree: ['x'] }, '', '/dashboard/form')
    await back()
  }

  it('re-arms when the form route is shown again, without opening the prompt or falling back', async () => {
    vi.useFakeTimers()
    const { result } = setup(true)
    await backDiscardOffRoute(result)
    expect(beforeUnload()).toBe(false)
    pushState.mockClear()
    await returnToForm()
    expect(pushState).toHaveBeenCalledTimes(1)
    expect(result.current.promptOpen).toBe(false)
    expect(beforeUnload()).toBe(true)
    expect((await click(link('/elsewhere'))).guardPrevented).toBe(true)
    await act(async () => { result.current.onPromptOpenChange(false) })
    await back()
    expect(result.current.promptOpen).toBe(true)
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(navigate).not.toHaveBeenCalled()
  })

  it('does not re-arm while a submit is in flight', async () => {
    vi.useFakeTimers()
    const { result } = setup(true)
    await backDiscardOffRoute(result)
    await act(async () => { result.current.suspend() })
    pushState.mockClear()
    await returnToForm()
    expect(pushState).not.toHaveBeenCalled()
    expect(beforeUnload()).toBe(false)
    expect(result.current.promptOpen).toBe(false)
  })

  it('re-arms after a link Discard when the user Backs onto the still-mounted form', async () => {
    const { result } = setup(true)
    await click(link('/dashboard/elsewhere'))
    await act(async () => { result.current.discard() })
    expect(replace).toHaveBeenCalledWith('/dashboard/elsewhere')
    window.history.replaceState({ __NA: true }, '', '/dashboard/elsewhere') // the replace committed
    expect(beforeUnload()).toBe(false)
    pushState.mockClear()
    await returnToForm()
    expect(pushState).toHaveBeenCalledTimes(1)
    expect(beforeUnload()).toBe(true)
    expect(result.current.promptOpen).toBe(false)
  })
})

describe('useUnsavedChangesGuard — same-page fragment links (review round 1)', () => {
  it('a #hash navigation fires popstate but opens no dialog and the guard stays armed', async () => {
    const { result } = setup(true)
    await fragmentNav('#main-content')
    pushState.mockClear()
    expect(result.current.promptOpen).toBe(false)
    // A later real Back (to the guard entry: URL without the hash, copied state) still prompts.
    window.history.replaceState({ __NA: true, tree: ['x'] }, '', '/dashboard/form')
    await act(async () => { window.dispatchEvent(new PopStateEvent('popstate', { state: { __NA: true } })) })
    expect(result.current.promptOpen).toBe(true)
    expect(pushState).toHaveBeenCalledTimes(1)
  })
})

describe('useUnsavedChangesGuard — save', () => {
  it('suspends every guard during a save, so a successful save never prompts', async () => {
    const { result } = setup(true)
    await act(async () => { result.current.suspend() })
    expect(beforeUnload()).toBe(false)
    expect((await click(link('/elsewhere'))).guardPrevented).toBe(false)
    pushState.mockClear()
    await back()
    expect(pushState).not.toHaveBeenCalled()
    expect(result.current.promptOpen).toBe(false)
  })

  it('a failed save (resume) re-arms every guard', async () => {
    const { result } = setup(true)
    await act(async () => { result.current.suspend() })
    await act(async () => { result.current.resume() })
    expect(beforeUnload()).toBe(true)
    expect((await click(link('/elsewhere'))).guardPrevented).toBe(true)
    await act(async () => { result.current.onPromptOpenChange(false) })
    await back()
    expect(result.current.promptOpen).toBe(true)
  })

  it('a failed save re-pushes the guard when a Back during the save consumed it', async () => {
    const { result } = setup(true)
    await act(async () => { result.current.suspend() })
    await back() // ignored, but it popped the guard entry
    pushState.mockClear()
    await act(async () => { result.current.resume() })
    expect(pushState).toHaveBeenCalledTimes(1)
  })

  it('resume without a save in flight is a no-op', async () => {
    const { result } = setup(true)
    pushState.mockClear()
    await act(async () => { result.current.resume() })
    expect(pushState).not.toHaveBeenCalled()
    expect(beforeUnload()).toBe(true)
  })
})

describe('useUnsavedChangesGuard — link Discard replaces the guard entry (#1609)', () => {
  it('replaces (not pushes) while the guard entry is on top, so no guard copy stays behind', async () => {
    const { result } = setup(true)
    await click(link('/dashboard/elsewhere?x=1'))
    await act(async () => { result.current.discard() })
    expect(replace).toHaveBeenCalledWith('/dashboard/elsewhere?x=1')
    expect(navigate).not.toHaveBeenCalled()
  })

  it('still ignores a link to the current route (no replace, stays armed)', async () => {
    const { result } = setup(true)
    await click(link('/dashboard/form'))
    await act(async () => { result.current.discard() })
    expect(replace).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
    expect(beforeUnload()).toBe(true)
  })

  it('Back from the destination onto the still-mounted form re-arms with exactly one fresh guard entry', async () => {
    const { result } = setup(true)
    await click(link('/dashboard/elsewhere'))
    await act(async () => { result.current.discard() })
    window.history.replaceState({ __NA: true }, '', '/dashboard/elsewhere') // the replace committed
    window.history.replaceState({ __NA: true, tree: ['x'] }, '', '/dashboard/form')
    pushState.mockClear()
    await back() // Back from the destination onto the still-mounted form entry
    expect(pushState).toHaveBeenCalledTimes(1) // exactly one fresh guard entry
    expect(result.current.promptOpen).toBe(false)
  })
})

describe('useUnsavedChangesGuard — historyMode (#1609)', () => {
  it('is push when clean (no guard entry exists)', () => {
    const { result } = setup(false)
    expect(result.current.historyMode()).toBe('push')
  })

  it('is replace while armed with the guard entry on top', async () => {
    const { result } = setup(true)
    expect(result.current.historyMode()).toBe('replace')
    await back() // re-pushed: still on top
    expect(result.current.historyMode()).toBe('replace')
  })

  it('is push once a save is in flight (the guard entry is no longer ours to replace)', async () => {
    const { result } = setup(true)
    await act(async () => { result.current.suspend() })
    expect(result.current.historyMode()).toBe('push')
  })
})

describe('useUnsavedChangesGuard — skip link while armed (#1612)', () => {
  it('adds no history entry: the hash lands on the current entry, state kept, target focused', async () => {
    const target = document.createElement('main')
    target.id = 'main-content'
    target.setAttribute('tabindex', '-1')
    document.body.appendChild(target)
    const scroll = vi.fn()
    target.scrollIntoView = scroll
    const replaceState = vi.spyOn(window.history, 'replaceState')
    try {
      const { result } = setup(true)
      pushState.mockClear()
      await click(link('#main-content'))
      expect(pushState).not.toHaveBeenCalled()
      expect(replaceState).toHaveBeenCalledWith({ __NA: true, tree: ['x'] }, '', '/dashboard/form#main-content')
      expect(window.location.hash).toBe('#main-content')
      expect(window.history.state).toEqual({ __NA: true, tree: ['x'] })
      expect(document.activeElement).toBe(target)
      expect(scroll).toHaveBeenCalled()
      expect(result.current.promptOpen).toBe(false)
    } finally {
      target.remove()
    }
  })

  it('also handles an absolute same-page URL with a hash, and leaves modified clicks alone', async () => {
    const { result } = setup(true)
    pushState.mockClear()
    await click(link('/dashboard/form#a'), { ctrlKey: true })
    expect(window.location.hash).toBe('')
    await click(link('/dashboard/form#a'))
    expect(window.location.hash).toBe('#a')
    expect(pushState).not.toHaveBeenCalled()
    expect(result.current.promptOpen).toBe(false)
  })

  it('does not intercept while clean', async () => {
    setup(false)
    const replaceState = vi.spyOn(window.history, 'replaceState')
    await click(link('#main-content'))
    expect(replaceState).not.toHaveBeenCalled()
  })

  it('Back after a skip link, then Discard, goes back two entries and reaches the page before the form', async () => {
    go.mockRestore() // real jsdom traversal for this one
    window.history.pushState({ __NA: true, tree: ['e'] }, '', '/dashboard/earlier')
    window.history.pushState({ __NA: true, tree: ['f'] }, '', '/dashboard/form')
    const { result } = setup(true) // history: [earlier, form, guard]
    await click(link('#main-content')) // replaces the guard entry's URL: [earlier, form, guard#main-content]
    expect(window.location.hash).toBe('#main-content')
    await act(async () => { window.history.back() })
    await vi.waitFor(() => expect(result.current.promptOpen).toBe(true)) // landed on the form entry, a real Back
    expect(window.location.pathname).toBe('/dashboard/form')
    await act(async () => { result.current.discard() })
    await vi.waitFor(() => expect(window.location.pathname).toBe('/dashboard/earlier'))
    await new Promise((r) => setTimeout(r, 450)) // past the leave check
    expect(navigate).not.toHaveBeenCalled()
  })
})

describe('useUnsavedChangesGuard — null-state entries never re-arm or get pushed (Fable R4)', () => {
  it('a skip-link (fragment) popstate while leaving pushes nothing and does not re-arm', async () => {
    const { result } = setup(true)
    await click(link('/dashboard/elsewhere'))
    await act(async () => { result.current.discard() }) // leaving; the navigation is in flight (route not changed yet)
    await fragmentNav('#main-content') // null state, same route, hash only
    pushState.mockClear()
    expect(pushState).not.toHaveBeenCalled()
    expect(beforeUnload()).toBe(false) // still leaving: not re-armed
  })

  it('pushGuard copies the form entry state even when the entry it sits on has none', () => {
    setup(true)
    window.history.replaceState(null, '', '/dashboard/form') // a null-state entry underneath
    pushState.mockClear()
    window.dispatchEvent(new PopStateEvent('popstate', { state: { __NA: true } }))
    expect(pushState).toHaveBeenCalledTimes(1)
    expect(pushState.mock.calls[0][0]).toEqual({ __NA: true, tree: ['x'] })
  })
})

// Failure caught: a form that goes clean in place (Save, Discard, an edit typed back) kept its guard entry,
// so history held a residue copy of the form and the next edit never pushed a fresh guard: a Back then left
// the page with the edits unprotected (the Form tab, #2595).
describe('useUnsavedChangesGuard — clean in place', () => {
  it('going dirty -> clean while mounted consumes the guard entry once, and its popstate opens nothing', async () => {
    const backSpy = vi.spyOn(window.history, 'back').mockImplementation(() => {})
    const { result, setDirty } = setup(true)
    expect(pushState).toHaveBeenCalledTimes(1)
    setDirty(false)
    expect(backSpy).toHaveBeenCalledTimes(1)
    await back() // the traversal's own popstate
    expect(result.current.promptOpen).toBe(false)
    expect(pushState).toHaveBeenCalledTimes(1) // not re-pushed
  })

  it('keeps the scroll position the user had when the guard entry is consumed (R2-F1)', async () => {
    vi.spyOn(window.history, 'back').mockImplementation(() => {})
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
    const { setDirty } = setup(true)
    Object.defineProperty(window, 'scrollX', { value: 0, configurable: true })
    Object.defineProperty(window, 'scrollY', { value: 480, configurable: true })
    setDirty(false)
    // The browser restores the first edit's offset during the traversal.
    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true })
    await back()
    expect(scrollTo).toHaveBeenCalledWith(0, 480)
  })

  it('edit, clean in place, Back, edit, Back: the second edit arms a fresh guard and Back still prompts', async () => {
    const backSpy = vi.spyOn(window.history, 'back').mockImplementation(() => {})
    const { result, setDirty } = setup(true)
    setDirty(false)
    await back() // consumed
    await back() // a real Back on the clean form: nothing to ask
    expect(result.current.promptOpen).toBe(false)
    setDirty(true)
    expect(pushState).toHaveBeenCalledTimes(2) // a fresh guard entry from a clean history
    await back()
    expect(result.current.promptOpen).toBe(true)
    expect(backSpy).toHaveBeenCalledTimes(1)
  })

  it('unmounting while dirty leaves history alone (the IDOF form relies on this)', () => {
    const backSpy = vi.spyOn(window.history, 'back').mockImplementation(() => {})
    const { unmount } = setup(true)
    unmount()
    expect(backSpy).not.toHaveBeenCalled()
  })
})
