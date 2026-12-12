// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element
  default: (p: { src: string; alt: string }) => <img src={p.src} alt={p.alt} />,
}))

import BatchPrintView, { IMAGE_WAIT_CAP_MS } from '../BatchPrintView'
import { printProps } from '../../[id]/print/__tests__/print-fixture'
import { signatureKey } from '@/lib/signatures/slots'

const doc = (id: string, over: Parameters<typeof printProps>[0] = {}) => ({
  id,
  props: printProps({ report: { ...printProps().report, id, control_no: `AO-${id}` }, ...over }),
})

// jsdom never loads images, so `complete` is the test's lever: an image is "loaded" only once it is in this set.
const loaded = new Set<HTMLImageElement>()
beforeEach(() => {
  vi.useFakeTimers()
  window.print = vi.fn()
  loaded.clear()
  vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockImplementation(function (this: HTMLImageElement) {
    return loaded.has(this)
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})
const rootImgs = (c: HTMLElement) => Array.from(c.querySelectorAll<HTMLImageElement>('.print-root img'))

describe('BatchPrintView', () => {
  it('three documents → ONE .print-root, ONE stylesheet, three documents, a page break before each after the first', () => {
    const { container } = render(
      <BatchPrintView signatureImages={{}} docs={[doc('a'), doc('b', { voidLabel: null, ddo: null }), doc('c')]} skipped={[]} skippedTotal={0} />,
    )
    expect(container.querySelectorAll('.print-root')).toHaveLength(1)
    expect(container.querySelectorAll('style')).toHaveLength(1)
    const sections = Array.from(container.querySelectorAll('.print-root > section')) as HTMLElement[]
    expect(sections).toHaveLength(3)
    // each document is two copies (+ a DDO page when it has one)
    expect(sections.map((s) => s.querySelectorAll('.copy').length)).toEqual([2, 2, 2])
    expect(sections.map((s) => s.querySelectorAll('.ddo').length)).toEqual([1, 0, 1])
    expect(sections[0].style.breakBefore).toBe('')
    expect(sections[0].style.pageBreakBefore).toBe('')
    expect(sections[1].style.breakBefore).toBe('page')
    expect(sections[1].style.pageBreakBefore).toBe('always')
    expect(sections[2].style.breakBefore).toBe('page')
    // documents stay in the given order
    expect(sections.map((s) => s.textContent?.match(/AO-[abc]/)?.[0])).toEqual(['AO-a', 'AO-b', 'AO-c'])
  })

  it('every image already loaded → prints once, at once, and never again', () => {
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true)
    render(<BatchPrintView signatureImages={{}} docs={[doc('a'), doc('b')]} skipped={[]} skippedTotal={0} />)
    expect(window.print).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(IMAGE_WAIT_CAP_MS * 2)
    expect(window.print).toHaveBeenCalledTimes(1)
  })

  it('waits for EVERY image (load or error), then prints exactly once', async () => {
    const { container } = render(<BatchPrintView signatureImages={{}} docs={[doc('a'), doc('b'), doc('c')]} skipped={[]} skippedTotal={0} />)
    const imgs = rootImgs(container)
    expect(imgs.length).toBeGreaterThanOrEqual(3)
    // no fixed 300 ms delay any more: time passing alone prints nothing
    vi.advanceTimersByTime(IMAGE_WAIT_CAP_MS - 1)
    expect(window.print).not.toHaveBeenCalled()
    // all but the last settle (a mix of load and error): still waiting
    for (const [i, img] of imgs.slice(0, -1).entries()) {
      await act(async () => { img.dispatchEvent(new Event(i % 2 ? 'error' : 'load')) })
    }
    expect(window.print).not.toHaveBeenCalled()
    await act(async () => { imgs[imgs.length - 1].dispatchEvent(new Event('load')) })
    expect(window.print).toHaveBeenCalledTimes(1)
    // the cap timer, repeated events and a re-render must not print again
    await act(async () => { imgs[0].dispatchEvent(new Event('load')) })
    vi.advanceTimersByTime(IMAGE_WAIT_CAP_MS * 2)
    expect(window.print).toHaveBeenCalledTimes(1)
  })

  it('an image that never settles cannot block the dialog: prints once at the cap', () => {
    render(<BatchPrintView signatureImages={{}} docs={[doc('a')]} skipped={[]} skippedTotal={0} />)
    vi.advanceTimersByTime(IMAGE_WAIT_CAP_MS - 1)
    expect(window.print).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(window.print).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(IMAGE_WAIT_CAP_MS * 2)
    expect(window.print).toHaveBeenCalledTimes(1)
  })

  it('unmounting while images are pending never opens the dialog', () => {
    const { container, unmount } = render(<BatchPrintView signatureImages={{}} docs={[doc('a')]} skipped={[]} skippedTotal={0} />)
    const imgs = rootImgs(container)
    unmount()
    imgs.forEach((img) => img.dispatchEvent(new Event('load')))
    vi.advanceTimersByTime(IMAGE_WAIT_CAP_MS * 2)
    expect(window.print).not.toHaveBeenCalled()
  })

  it('the screen-only header counts the orders and lists skipped rows with their label and reason', () => {
    const { container } = render(
      <BatchPrintView
        signatureImages={{}}
        docs={[doc('a')]}
        skipped={[{ id: 's1', reason: 'Not a printable order.', label: 'RITA RBTD' }, { id: 's2', reason: 'Order not found.' }]}
        skippedTotal={2}
      />,
    )
    expect(screen.getByText('1 order')).toBeTruthy()
    expect(screen.getByText('2 rows were not printed')).toBeTruthy()
    expect(screen.getByText('RITA RBTD — Not a printable order.')).toBeTruthy()
    expect(screen.getByText('Order not found.')).toBeTruthy()
    // it lives in the toolbar, which the print CSS hides
    expect(container.querySelector('.toolbar')?.contains(screen.getByTestId('skipped-list'))).toBe(true)
  })

  it('the page sends the first 50 skipped rows plus the total: the view lists them and counts the rest', () => {
    const skipped = Array.from({ length: 50 }, (_, i) => ({ id: `s${i}`, reason: 'Not a printable order.', label: `G${i}` }))
    const { container } = render(<BatchPrintView signatureImages={{}} docs={[doc('a')]} skipped={skipped} skippedTotal={120} />)
    expect(container.querySelectorAll('[data-testid="skipped-list"] li')).toHaveLength(50)
    expect(screen.getByText('120 rows were not printed')).toBeTruthy()
    expect(screen.getByText('…and 70 more.')).toBeTruthy()
  })

  it('over the cap: the message under "Narrow the filter", no documents, no print call', () => {
    const { container } = render(<BatchPrintView overCap message="Too many rows (201). Refine the filter to ≤ 200." />)
    expect(screen.getByRole('heading', { name: 'Narrow the filter' })).toBeTruthy()
    expect(screen.getByText('Too many rows (201). Refine the filter to ≤ 200.')).toBeTruthy()
    expect(container.querySelector('.print-root')).toBeNull()
    expect(container.querySelectorAll('.copy')).toHaveLength(0)
    vi.advanceTimersByTime(10_000)
    expect(window.print).not.toHaveBeenCalled()
  })

  it('nothing printable: says so, lists the skipped rows and never opens the print dialog', () => {
    render(<BatchPrintView signatureImages={{}} docs={[]} skipped={[{ id: 's1', reason: 'Not a printable order.', label: 'RITA RBTD' }]} skippedTotal={1} />)
    expect(screen.getByText('Nothing to print')).toBeTruthy()
    expect(screen.getByText('RITA RBTD — Not a printable order.')).toBeTruthy()
    vi.advanceTimersByTime(10_000)
    expect(window.print).not.toHaveBeenCalled()
  })

  it('draws every order\'s signatures from the ONE batch-wide map of server-resolved data URLs, never from the stored ref', () => {
    const sig = (o: { prep?: string; appr?: string }) => ({
      preparedBy: { full_name: 'P', position: 'X', signature_url: o.prep ?? null },
      approvedBy: { full_name: 'A', position: 'Y', signature_url: o.appr ?? null },
      ddo: null,
    })
    const images = {
      [signatureKey('ao-preparer', '/signatures/sample.png')]: 'data:image/jpeg;base64,PREP',
      [signatureKey('ao-approver', 'sig:ao-approver/a.png')]: 'data:image/jpeg;base64,APPR',
    }
    const { container } = render(
      <BatchPrintView
        signatureImages={images}
        docs={[
          doc('a', sig({ prep: '/signatures/sample.png', appr: 'sig:ao-approver/a.png' })),
          doc('b', sig({ prep: '/signatures/sample.png', appr: 'sig:ao-approver/a.png' })),
          doc('c', sig({ prep: '/signatures/unresolved.png' })),
        ]}
        skipped={[]}
        skippedTotal={0}
      />,
    )
    const srcs = Array.from(container.querySelectorAll<HTMLImageElement>('img.sig-img')).map((i) => i.getAttribute('src'))
    // 2 orders x 2 copies x (preparer + approver); the third order's ref has no resolved image, so it draws nothing
    expect(srcs).toHaveLength(8)
    expect(new Set(srcs)).toEqual(new Set(['data:image/jpeg;base64,PREP', 'data:image/jpeg;base64,APPR']))
  })

  describe('installed-app tip', () => {
    const setStandalone = (matches: boolean) => {
      window.matchMedia = ((q: string) => ({
        matches, media: q, onchange: null, addEventListener: () => {}, removeEventListener: () => {},
        addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia
    }
    afterEach(() => {
      // @ts-expect-error restore jsdom default (no matchMedia)
      delete window.matchMedia
    })

    it('in the installed app window the toolbar shows the "Open supported links" tip beside Print', () => {
      setStandalone(true)
      const { container } = render(<BatchPrintView signatureImages={{}} docs={[doc('a')]} skipped={[]} skippedTotal={0} />)
      const tip = screen.getByTestId('app-window-print-tip')
      expect(tip.textContent).toContain('"Open supported links"')
      expect(container.querySelector('.toolbar')?.contains(tip)).toBe(true)
    })

    it('in a normal browser tab there is no tip', () => {
      setStandalone(false)
      render(<BatchPrintView signatureImages={{}} docs={[doc('a')]} skipped={[]} skippedTotal={0} />)
      expect(screen.queryByTestId('app-window-print-tip')).toBeNull()
    })
  })
})
