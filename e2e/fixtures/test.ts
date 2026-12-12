// THE entry point for e2e specs: `import { test, expect } from '<…>/fixtures/test'` instead of '@playwright/test'.
// It re-exports @playwright/test and extends `test` with an AUTO fixture, `dupProbe`, that watches every browser
// context of every test for the "element resolved to 2 elements" flake (#1387): a streamed React Suspense boundary
// client-rendered while its server copy is still parked in `<div hidden id="S:N">`, so an id exists twice.
// `npm run lint:e2e-fixture` fails any other file under e2e/ that value-imports @playwright/test, and
// e2e/reporters/dup-summary.ts fails the run for a test that ran without this fixture's `dup-probe` annotation.
//
// What it records, per test attempt (all of it lands in one `dup-probe` JSON attachment):
//   dup-window     an id inside a parked `div[hidden][id^="S:"]` that ALSO exists outside it. FAILS the attempt
//                  by default (see below; thrown after `use()`, naming url / segment / id).
//   stuck-segment  a segment parked for > 1.5 s            } report-only: never shown to be flake causes, and
//   hydration      React #418/#421/#423, $RC/$RS/$RV/$RX,   } some pages legitimately park a slow segment. They
//                  parentNode and "did not match" errors    } are attached and counted in the job summary.
//   end-state      duplicate ids / still-parked segments in each page when the test (or its context) ends
//   window-error / page-error   uncaught errors seen by the page
// A dup-window event also carries rb/rt (the streaming runtime's queue + timer) and docMs (navigation timing), and an
// attempt with at least one dup window gets a second attachment, `dup-probe-network`: a per-page request timeline
// (ms since the page's first request, method, path, server-action / RSC flags; capped at 200; no headers or bodies).
//
// CONTEXT PROBE (#1452, off by default): E2E_CTX_PROBE=1, or test.use({ ctxProbe: true }) in one spec, also records which
// context-provider change or update client-renders a still-parked boundary (ctx-change, boundary-reveal, history,
// rsc-fetch events; see e2e/fixtures/dup-probe-init.ts). A dup-window failure message then lists them. E2E_NO_MINIFY=1 at BUILD time
// (next.config.ts) keeps the client bundle's component names readable for it.
//
// EVERY context is instrumented, not just the default one: specs build their own with `browser.newContext()`
// (and `browser.newPage()` goes through it too). For the test's duration the fixture wraps that browser's
// `newContext`, so each new context gets the init script and the page watchers BEFORE any navigation, and wraps
// each context's `close` so the end-of-test scan runs on its pages before they are gone. Events live in the
// test-scoped array, so they survive the context closing. The wrappers are restored in teardown (the browser is
// worker-scoped and shared by later tests).
//
// A DUP WINDOW FAILS THE ATTEMPT (`dupProbeFail` defaults to true). It used to be report-only because it fired widely
// (53 windows across ~8 pages in one CI run) with no app-level trigger. Root cause and fix: #1452. Shell providers
// mounted in the dashboard layouts (NavGroupMemory, PortalBadgeProvider, UnreadNotificationsProvider) changed their
// context value while a page's loading boundary was still dehydrated, so React client-rendered the boundary next to its
// hidden server copy. They now publish a stable store (lib/ui/value-store.ts, read via useSyncExternalStore), and
// e2e/streaming-reveal.spec.ts guards it with the reveal deferred to ~3 s. A spec that must keep the failure off writes
// `test.use({ dupProbeFail: false })` with a reason in a comment. Events are attached and counted either way; the
// adoption check (every test must use this fixture) fails the run.
import { test as base, type BrowserContext, type Page } from '@playwright/test'
import {
  NETWORK_ATTACHMENT,
  PROBE_ANNOTATION,
  PROBE_ATTACHMENT,
  createNetworkTimeline,
  dupWindowFailureMessage,
  isHydrationText,
  parseProbeConsole,
  type DupProbeEvent,
} from '../reporters/dup-summary-core'
import { buildInitScript } from './dup-probe-init'

export * from '@playwright/test'

const SCAN_TIMEOUT_MS = 5000

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([p, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))])

// The ctx-change / boundary-reveal / history / rsc-fetch records of the context probe (e2e/fixtures/dup-probe-init.ts), one line each,
// for the failure message of a spec that fails on dup windows: names the provider or update that fired.
const CTX_KINDS = new Set(['ctx-change', 'boundary-reveal', 'history', 'rsc-fetch'])
export function ctxProbeLines(events: readonly DupProbeEvent[], max = 40): string {
  const rows = events.filter((e) => CTX_KINDS.has(e.kind))
  if (rows.length === 0) return ''
  const lines = rows.slice(0, max).map((e) => {
    const { kind, at: _at, ...rest } = e
    void _at
    return '  - ' + kind + ' ' + JSON.stringify(rest)
  })
  return (
    '\nctx probe: ' + rows.length + ' record' + (rows.length === 1 ? '' : 's') + ' while a streamed segment was parked ' +
    '(t = page ms, pending = parked segments, path = fiber index path, chain/owner = nearest named components):\n' +
    lines.join('\n') + (rows.length > max ? '\n  … and ' + (rows.length - max) + ' more (see the "dup-probe" attachment)' : '')
  )
}

export const test = base.extend<{ dupProbe: void; dupProbeFail: boolean; ctxProbe: boolean }>({
  // A dup window fails the attempt (#1452 fixed); opt out per spec with test.use({ dupProbeFail: false }) and a reason.
  dupProbeFail: [true, { option: true }],
  // Off by default: the light 50 ms scan is all every other spec pays for. E2E_CTX_PROBE=1 (read here, in Node, and
  // baked into the init script) or test.use({ ctxProbe: true }) adds the fiber-commit probe (e2e/fixtures/dup-probe-init.ts).
  ctxProbe: [process.env.E2E_CTX_PROBE === '1', { option: true }],
  dupProbe: [
    async ({ browser, dupProbeFail, ctxProbe }, use, testInfo) => {
      // First thing, so even a crashed or timed-out attempt carries the adoption marker the reporter checks.
      testInfo.annotations.push({ type: PROBE_ANNOTATION })

      const events: DupProbeEvent[] = []
      const instrumented = new Set<BrowserContext>()
      const scanned = new WeakSet<BrowserContext>()
      const restores: Array<() => void> = []
      // One request timeline per watched page; attached only when the attempt recorded a dup window.
      const timelines: Array<{ page: number; timeline: ReturnType<typeof createNetworkTimeline> }> = []

      const watchPage = (page: Page) => {
        const timeline = createNetworkTimeline()
        timelines.push({ page: timelines.length, timeline })
        page.on('request', (r) => {
          try {
            timeline.record(
              { url: r.url(), method: r.method(), hasActionHeader: !!r.headers()['next-action'] },
              Date.now(),
            )
          } catch {
            // evidence only: a request we cannot describe must never fail a test
          }
        })
        page.on('console', (m) => {
          const text = m.text()
          const probe = parseProbeConsole(text)
          if (probe) {
            events.push({ at: Date.now(), ...probe.data, kind: probe.kind })
          } else if (m.type() === 'error' && isHydrationText(text)) {
            events.push({ at: Date.now(), kind: 'hydration', text: text.slice(0, 1500), url: page.url() })
          }
        })
        page.on('pageerror', (e) => {
          const text = String(e.stack || e.message).slice(0, 1500)
          events.push({ at: Date.now(), kind: isHydrationText(text) ? 'hydration' : 'page-error', text, url: page.url() })
        })
      }

      // End-of-test (or end-of-context) scan: duplicate ids anywhere on the page, parked segments still in the DOM.
      const scanContext = async (context: BrowserContext) => {
        if (scanned.has(context)) return
        scanned.add(context)
        for (const page of context.pages()) {
          const state = await withTimeout(
            page
              .evaluate(() => {
                const c = new Map<string, number>()
                for (const n of document.querySelectorAll('[id]')) if (n.id && !/^(S|B|P):/.test(n.id)) c.set(n.id, (c.get(n.id) || 0) + 1)
                return {
                  dupIds: [...c].filter(([, v]) => v > 1).map(([k]) => k).slice(0, 20),
                  hiddenSegments: document.querySelectorAll('div[hidden][id^="S:"]').length,
                  url: location.pathname,
                }
              })
              .catch(() => null),
            SCAN_TIMEOUT_MS,
          )
          if (state && (state.dupIds.length || state.hiddenSegments)) events.push({ at: Date.now(), kind: 'end-state', ...state })
        }
      }

      const instrument = async (context: BrowserContext) => {
        if (instrumented.has(context)) return
        instrumented.add(context)
        await context.addInitScript(buildInitScript(ctxProbe))
        context.pages().forEach(watchPage)
        context.on('page', watchPage)
        const originalClose = context.close
        context.close = async (options) => {
          await scanContext(context)
          return originalClose.call(context, options)
        }
        restores.push(() => {
          context.close = originalClose
        })
      }

      // A context made before this fixture ran (set-up order between auto and requested fixtures is not part of
      // Playwright's contract) is instrumented too; nothing has navigated in it yet.
      for (const context of browser.contexts()) await instrument(context)

      const originalNewContext = browser.newContext
      browser.newContext = async (options) => {
        const context = await originalNewContext.call(browser, options)
        await instrument(context)
        return context
      }
      restores.push(() => {
        browser.newContext = originalNewContext
      })

      try {
        await use()
        for (const context of instrumented) await scanContext(context)
      } finally {
        for (const restore of restores.reverse()) restore()
        if (events.length) {
          await testInfo.attach(PROBE_ATTACHMENT, { body: JSON.stringify(events, null, 1), contentType: 'application/json' })
        }
        if (events.some((e) => e.kind === 'dup-window')) {
          const network = timelines.map(({ page, timeline }) => ({ page, requests: timeline.entries }))
          await testInfo.attach(NETWORK_ATTACHMENT, { body: JSON.stringify(network, null, 1), contentType: 'application/json' })
        }
      }

      const failure = dupWindowFailureMessage(events)
      if (failure && dupProbeFail) throw new Error(failure + ctxProbeLines(events))
    },
    { auto: true },
  ],
})
