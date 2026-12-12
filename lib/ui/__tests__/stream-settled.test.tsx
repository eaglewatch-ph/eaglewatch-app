import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetStreamSettledForTests, whenStreamSettled } from '../stream-settled'

let readyState: DocumentReadyState = 'loading'

beforeEach(() => {
  resetStreamSettledForTests()
  readyState = 'loading'
  Object.defineProperty(document, 'readyState', { configurable: true, get: () => readyState })
})

afterEach(() => {
  vi.useRealTimers()
  document.body.innerHTML = ''
  delete (document as { readyState?: unknown }).readyState
})

/** A streamed part that has arrived but is not revealed yet, as React parks it. */
function parkSegment(): HTMLElement {
  const seg = document.createElement('div')
  seg.hidden = true
  seg.id = 'S:0'
  document.body.appendChild(seg)
  return seg
}

function finishLoading() {
  readyState = 'interactive'
  document.dispatchEvent(new Event('readystatechange'))
}

async function isResolved(p: Promise<void>): Promise<boolean> {
  let done = false
  void p.then(() => { done = true })
  await new Promise((r) => setTimeout(r, 0))
  return done
}

describe('whenStreamSettled', () => {
  it('resolves at once when the page has loaded and nothing is parked', async () => {
    readyState = 'complete'
    expect(await isResolved(whenStreamSettled())).toBe(true)
  })

  it('waits for the HTML to finish arriving', async () => {
    const p = whenStreamSettled()
    expect(await isResolved(p)).toBe(false)
    finishLoading()
    expect(await isResolved(p)).toBe(true)
  })

  it('waits for every parked part to be revealed', async () => {
    const seg = parkSegment()
    const p = whenStreamSettled()
    finishLoading()
    expect(await isResolved(p)).toBe(false)
    seg.remove() // React's reveal moves the content out and drops the hidden div
    expect(await isResolved(p)).toBe(true)
  })

  it('stays settled for later calls, even once a later page parks a part', async () => {
    readyState = 'complete'
    await whenStreamSettled()
    parkSegment()
    expect(await isResolved(whenStreamSettled())).toBe(true)
  })

  it('gives up waiting after ten seconds so real work is never held forever', async () => {
    vi.useFakeTimers()
    parkSegment()
    let done = false
    void whenStreamSettled().then(() => { done = true })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
  })
})
