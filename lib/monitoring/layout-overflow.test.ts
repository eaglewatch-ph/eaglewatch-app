/**
 * jsdom has no layout engine, so every rect is stubbed per element.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  findOverflowCulprits,
  reportLayoutOverflow,
  reportIfCovered,
  _resetLayoutOverflowReportsForTests,
  _resetCoverReportsForTests,
} from './layout-overflow'

const captureExceptionLazy = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('./sentry-lazy', () => ({ captureExceptionLazy }))

const VW = 1000

function rect(el: Element, left: number, width: number, top = 0, height = 20) {
  el.getBoundingClientRect = () =>
    ({ left, right: left + width, width, top, bottom: top + height, height, x: left, y: top, toJSON() {} }) as DOMRect
}

/** Build `html` into <body> and give every element an in-bounds rect unless overridden. */
function mount(html: string) {
  document.body.innerHTML = html
  for (const el of Array.from(document.body.querySelectorAll('*'))) rect(el, 0, 100)
}

beforeEach(() => {
  captureExceptionLazy.mockClear()
  _resetLayoutOverflowReportsForTests()
  _resetCoverReportsForTests()
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: VW })
})

describe('findOverflowCulprits', () => {
  it('names the outermost element past the right edge, not its children', () => {
    mount('<main id="m"><div class="card wide"><span class="name">x</span></div></main>')
    rect(document.querySelector('.card')!, 600, 900)
    rect(document.querySelector('.name')!, 1200, 200)
    const out = findOverflowCulprits(document.body, VW)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ right: 1500, width: 900 })
    expect(out[0].path).toBe('main#m > div.card.wide')
  })

  it('ignores content inside a horizontal scroller (a wide table in its own box)', () => {
    mount('<div class="scroller" style="overflow-x:auto"><table class="t"></table></div>')
    rect(document.querySelector('.scroller')!, 0, 900)
    rect(document.querySelector('.t')!, 0, 2000)
    expect(findOverflowCulprits(document.body, VW)).toEqual([])
  })

  it('still reports what the portal guard CLIPS — clip is the guard, not a scroller', () => {
    mount('<div class="guard" style="overflow-x:clip"><div class="drawer"></div></div>')
    rect(document.querySelector('.drawer')!, 900, 512)
    expect(findOverflowCulprits(document.body, VW).map((c) => c.path)).toEqual(['div.guard > div.drawer'])
  })

  it('catches an absolute sr-only label that escapes a scroller with no positioned ancestor (the TabBadge bug)', () => {
    mount('<div class="strip" style="overflow-x:auto"><a class="tab"><span class="badge"><span class="sr-only" style="position:absolute">2 unread</span></span></a></div>')
    rect(document.querySelector('.strip')!, 0, 900)
    rect(document.querySelector('.tab')!, 1700, 140)
    rect(document.querySelector('.badge')!, 1820, 18)
    rect(document.querySelector('.sr-only')!, 1837, 1, 0, 1)
    expect(findOverflowCulprits(document.body, VW).map((c) => c.path)).toEqual(['div.strip > a.tab > span.badge > span.sr-only'])
  })

  it('…and stays quiet once the badge is the containing block (position: relative)', () => {
    mount('<div class="strip" style="overflow-x:auto"><a class="tab"><span class="badge" style="position:relative"><span class="sr-only" style="position:absolute">2 unread</span></span></a></div>')
    rect(document.querySelector('.strip')!, 0, 900)
    rect(document.querySelector('.tab')!, 1700, 140)
    rect(document.querySelector('.badge')!, 1820, 18)
    rect(document.querySelector('.sr-only')!, 1837, 1, 0, 1)
    expect(findOverflowCulprits(document.body, VW)).toEqual([])
  })

  it('ignores fixed elements — they never widen the document', () => {
    mount('<div class="toast" style="position:fixed"></div>')
    rect(document.querySelector('.toast')!, 900, 400)
    expect(findOverflowCulprits(document.body, VW)).toEqual([])
  })

  it('never includes element text in what it reports', () => {
    mount('<div class="card">Dela Cruz, Juan</div>')
    rect(document.querySelector('.card')!, 800, 400)
    expect(JSON.stringify(findOverflowCulprits(document.body, VW))).not.toContain('Dela Cruz')
  })
})

describe('reportLayoutOverflow', () => {
  it('sends one tagged warning per pathname and nothing when the page fits', () => {
    mount('<div class="ok"></div>')
    reportLayoutOverflow('supervisors-portal')
    expect(captureExceptionLazy).not.toHaveBeenCalled()

    mount('<div class="wide"></div>')
    rect(document.querySelector('.wide')!, 0, 1600)
    reportLayoutOverflow('supervisors-portal')
    reportLayoutOverflow('supervisors-portal')
    expect(captureExceptionLazy).toHaveBeenCalledTimes(1)
    const [err, ctx] = captureExceptionLazy.mock.calls[0] as unknown as [Error, { tags: Record<string, string>; extra: { culprits: unknown[] } }]
    expect(err.name).toBe('LayoutOverflow')
    expect(ctx.tags).toEqual({ layout_overflow: 'true', surface: 'supervisors-portal' })
    expect(ctx.extra.culprits).toHaveLength(1)
  })
})

describe('reportIfCovered', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: VW })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })
  })

  it('reports the element that receives clicks aimed at the control', () => {
    mount('<a class="bell"><svg class="icon"></svg></a><div class="overlay"></div>')
    const bell = document.querySelector('.bell')!
    rect(bell, 900, 40, 20, 40)
    document.elementFromPoint = () => document.querySelector('.overlay')
    reportIfCovered(bell, 'notification-bell', 'supervisors-portal')
    expect(captureExceptionLazy).toHaveBeenCalledTimes(1)
    const [, ctx] = captureExceptionLazy.mock.calls[0] as unknown as [Error, { extra: { coveredBy: string } }]
    expect(ctx.extra.coveredBy).toBe('div.overlay')
  })

  it('stays quiet when the hit lands on the control or its own icon', () => {
    mount('<a class="bell"><svg class="icon"></svg></a>')
    const bell = document.querySelector('.bell')!
    rect(bell, 900, 40, 20, 40)
    document.elementFromPoint = () => document.querySelector('.icon')
    reportIfCovered(bell, 'notification-bell', 'supervisors-portal')
    expect(captureExceptionLazy).not.toHaveBeenCalled()
  })

  describe('overlays that are meant to cover the control', () => {
    /** A bell at (900,20) with `overlayHtml` mounted beside it; the hit lands on `.hit`. */
    function coveredBy(overlayHtml: string, pageHtml = '<a class="bell"><svg class="icon"></svg></a>') {
      mount(pageHtml + overlayHtml)
      const bell = document.querySelector('.bell')!
      rect(bell, 900, 40, 20, 40)
      document.elementFromPoint = () => document.querySelector('.hit')
      reportIfCovered(bell, 'notification-bell', 'supervisors-portal')
    }

    it('a plain stray div is still reported', () => {
      coveredBy('<div class="hit stray"></div>')
      expect(captureExceptionLazy).toHaveBeenCalledTimes(1)
    })

    it('ignores a sonner toast over the bell', () => {
      coveredBy('<section><ol data-sonner-toaster class="toaster"><li data-sonner-toast><div class="hit">Saved</div></li></ol></section>')
      expect(captureExceptionLazy).not.toHaveBeenCalled()
    })

    it('ignores a popover / dropdown / tooltip (Radix popper wrapper) over the bell', () => {
      coveredBy('<div data-radix-popper-content-wrapper><div data-slot="popover-content" class="hit"></div></div>')
      expect(captureExceptionLazy).not.toHaveBeenCalled()
    })

    it.each([
      ['dialog overlay', '<div data-slot="dialog-overlay" data-state="open" class="hit"></div>'],
      ['alert-dialog overlay', '<div data-slot="alert-dialog-overlay" data-state="open" class="hit"></div>'],
      ['sheet overlay', '<div data-slot="sheet-overlay" data-state="open" class="hit"></div>'],
      ['dialog content', '<div role="dialog" data-state="open"><p class="hit">Are you sure?</p></div>'],
      ['alertdialog content', '<div role="alertdialog" data-state="open"><p class="hit">Are you sure?</p></div>'],
    ])('ignores a %s over the bell', (_name, html) => {
      coveredBy(html)
      expect(captureExceptionLazy).not.toHaveBeenCalled()
    })

    it('ignores any hit while a Radix modal has aria-hidden the page (the bell is deliberately inert)', () => {
      coveredBy(
        '<div class="hit stray"></div>',
        '<div data-aria-hidden="true" aria-hidden="true"><a class="bell"><svg class="icon"></svg></a></div>',
      )
      expect(captureExceptionLazy).not.toHaveBeenCalled()
    })

    it('ignores the mobile nav scrim while the nav drawer (aria-modal) is open', () => {
      coveredBy('<button class="hit" aria-label="Close menu"></button><div role="x" aria-modal="true"></div>')
      expect(captureExceptionLazy).not.toHaveBeenCalled()
    })

    it('a skipped hit does not latch: a real cover on a later scan is still reported', () => {
      mount('<a class="bell"></a><div class="toast" data-sonner-toaster></div><div class="stray"></div>')
      const bell = document.querySelector('.bell')!
      rect(bell, 900, 40, 20, 40)
      document.elementFromPoint = () => document.querySelector('.toast')
      reportIfCovered(bell, 'notification-bell', 'supervisors-portal')
      expect(captureExceptionLazy).not.toHaveBeenCalled()
      document.elementFromPoint = () => document.querySelector('.stray')
      reportIfCovered(bell, 'notification-bell', 'supervisors-portal')
      expect(captureExceptionLazy).toHaveBeenCalledTimes(1)
    })

    it('re-scans for real once a modal closes: the next scan reports a stray cover', () => {
      // A modal is open: Radix hides the page (bell inside) and its overlay
      // takes the hit. Skipped.
      mount('<div class="page" data-aria-hidden="true" aria-hidden="true"><a class="bell"></a></div>'
        + '<div data-slot="dialog-overlay" data-state="open" class="overlay"></div>')
      const bell = document.querySelector('.bell')!
      rect(bell, 900, 40, 20, 40)
      document.elementFromPoint = () => document.querySelector('.overlay')
      reportIfCovered(bell, 'notification-bell', 'supervisors-portal')
      expect(captureExceptionLazy).not.toHaveBeenCalled()
      // The modal closes: overlay gone, page un-hidden. An invisible box is
      // now what really sits on the bell.
      document.querySelector('.overlay')!.remove()
      const page = document.querySelector('.page')!
      page.removeAttribute('data-aria-hidden')
      page.removeAttribute('aria-hidden')
      page.insertAdjacentHTML('afterend', '<div class="stray"></div>')
      document.elementFromPoint = () => document.querySelector('.stray')
      reportIfCovered(bell, 'notification-bell', 'supervisors-portal')
      expect(captureExceptionLazy).toHaveBeenCalledTimes(1)
      const [, ctx] = captureExceptionLazy.mock.calls[0] as unknown as [Error, { extra: { coveredBy: string } }]
      expect(ctx.extra.coveredBy).toBe('div.stray')
    })
  })
})
