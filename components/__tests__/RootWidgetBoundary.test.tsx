// The containment layer for app/layout.tsx's five root-layout widgets.
//
// The load-bearing case is "throws in useEffect": that is the shape of the
// #1168 crash (InstallPrompt read localStorage in its effect, on a Chrome that
// denies the property read), and a boundary that only caught render-phase
// throws would not have helped at all. It is asserted explicitly below.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'
import { useEffect } from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { RootWidgetBoundary } from '@/components/RootWidgetBoundary'

const captureExceptionLazy = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ captureExceptionLazy }))

function ThrowsOnRender(): never {
  throw new Error('render boom')
}

function ThrowsInEffect() {
  useEffect(() => {
    throw new Error('effect boom')
  }, [])
  return <span>widget</span>
}

beforeEach(() => {
  captureExceptionLazy.mockClear()
  // React logs caught boundary errors; jsdom also re-reports the effect throw.
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('RootWidgetBoundary', () => {
  it('renders its child untouched when nothing throws', () => {
    render(
      <RootWidgetBoundary label="Ok">
        <span>widget</span>
      </RootWidgetBoundary>,
    )
    expect(screen.getByText('widget')).toBeInTheDocument()
  })

  it('swallows a render-phase throw and renders nothing', () => {
    const { container } = render(
      <RootWidgetBoundary label="Render">
        <ThrowsOnRender />
      </RootWidgetBoundary>,
    )
    expect(container.textContent).toBe('')
  })

  it('swallows a throw from useEffect — the #1168 shape — and renders nothing', () => {
    // Without a boundary this propagates out of the commit phase; in the real
    // app that means app/global-error.tsx replaces the entire document.
    const { container } = render(
      <RootWidgetBoundary label="Effect">
        <ThrowsInEffect />
      </RootWidgetBoundary>,
    )
    expect(container.textContent).toBe('')
  })

  it('confirms the useEffect throw really does escape an unwrapped widget', async () => {
    // The control for the test above: if React had swallowed effect throws on
    // its own, the boundary would be proving nothing.
    await expect(
      act(async () => {
        render(<ThrowsInEffect />)
      }),
    ).rejects.toThrow(/effect boom/)
  })

  it('reports the failure to Sentry tagged with the widget name', () => {
    render(
      <RootWidgetBoundary label="InstallPrompt">
        <ThrowsOnRender />
      </RootWidgetBoundary>,
    )
    expect(captureExceptionLazy).toHaveBeenCalledTimes(1)
    const [err, ctx] = captureExceptionLazy.mock.calls[0] as unknown as [Error, { tags: Record<string, string> }]
    expect(err.message).toBe('render boom')
    expect(ctx.tags.root_widget).toBe('InstallPrompt')
  })

  it('survives a reporting path that itself throws', () => {
    // componentDidCatch runs on the crash path. A throw HERE would escape the
    // boundary and land back at global-error — the exact outcome this prevents.
    captureExceptionLazy.mockImplementationOnce(() => {
      throw new Error('sentry module broken')
    })
    const { container } = render(
      <RootWidgetBoundary label="Broken">
        <ThrowsOnRender />
      </RootWidgetBoundary>,
    )
    expect(container.textContent).toBe('')
  })

  it('contains the failure to one widget — its siblings keep rendering', () => {
    // Why each widget gets its OWN boundary: ChunkErrorReloader and
    // StaleDeployNotice are recovery mechanisms, and a shared wrapper would
    // unmount them because the install banner threw.
    render(
      <>
        <RootWidgetBoundary label="Broken">
          <ThrowsOnRender />
        </RootWidgetBoundary>
        <RootWidgetBoundary label="Healthy">
          <span>still here</span>
        </RootWidgetBoundary>
      </>,
    )
    expect(screen.getByText('still here')).toBeInTheDocument()
  })
})

describe('app/layout.tsx wiring', () => {
  // Every test above passes just as happily when the root layout wraps NOTHING,
  // which is the entire deliverable. Assert the wiring against the source.
  const layout = readFileSync(resolve(__dirname, '../../app/layout.tsx'), 'utf8')

  const WIDGETS = [
    'ProgressBar',
    'ChunkErrorReloader',
    'StaleDeployNotice',
    'RegisterServiceWorker',
    'InstallPrompt',
  ]

  for (const widget of WIDGETS) {
    it(`wraps <${widget} /> in a RootWidgetBoundary`, () => {
      const re = new RegExp(
        `<RootWidgetBoundary label="${widget}">\\s*<${widget}\\s*/>\\s*</RootWidgetBoundary>`,
      )
      expect(layout).toMatch(re)
    })
  }

  it('leaves no root-layout widget unwrapped', () => {
    // The point of the suite: catch the NEXT widget someone adds as a sibling
    // of {children}. Rendered bare, it carries the same blast radius
    // InstallPrompt did, and nothing else in CI would notice.
    //
    // Exempt: the two Vercel widgets. They render only behind VERCEL_ENV, were
    // audited for this class (no storage / matchMedia / clipboard / cookie
    // access in their bundled dist), and wrapping third-party telemetry in our
    // boundary would report their internals as our widget failing. Adding to
    // this list is a decision someone has to make deliberately.
    const EXEMPT = new Set(['SpeedInsights', 'Analytics'])
    const body = layout.slice(layout.indexOf('<body'), layout.indexOf('</body>'))
    const contained = body.replace(
      /<RootWidgetBoundary[\s\S]*?<\/RootWidgetBoundary>/g,
      '',
    )
    const bare = [...contained.matchAll(/<([A-Z][A-Za-z]*)\s*\/>/g)]
      .map((m) => m[1])
      .filter((name) => !EXEMPT.has(name))
    expect(bare).toEqual([])
  })
})
