// Measure every touchable control on the phone-first routes, in WEBKIT, at
// iPhone-13 size — the one check that catches what `npm run lint:tap` cannot.
//
// The static guard reads class strings against a file allowlist. Both halves of
// that leak, and this suite exists because of what leaked through:
//
//   • A file nobody added to the allowlist is simply not checked. Every finding
//     that produced this suite was in one: `PageSizeSelect` shipped a 23px
//     <select> to the guard sound-off list, `MobileSortControl` — a `md:hidden`
//     control that can ONLY be touched by a thumb — was sized with a `min-h`
//     WebKit ignores on a select, and `LocationCapture`'s "Try again" (the only
//     way to recover a failed GPS capture on a filing form) was a 16px link.
//   • A file that IS on the allowlist can still pass while rendering a short
//     target, because what it renders is a COMPONENT, not a tag:
//     `GuardSoundoffFilters` has been allowlisted since the portal sweep and
//     imports TAP_MD itself, yet all three of its controls were 40px, because
//     they are `<SearchableSelect>` — invisible to a regex over `<button|input`.
//
// Rendering is the only thing that knows the answer to either. So: real engine,
// real cascade, real device metrics.
//
// WEBKIT specifically, not Chromium. A native `<select>` with `appearance:auto`
// ignores `min-height` and discards `padding` in WebKit and only there — the
// same markup measures 44px in Chromium and 23px on an iPhone. A Chromium run
// would report every one of these clean. See `lib/ui/tap-target.ts`.
import { test, expect, type Page } from '../fixtures/test'

/** Apple's HIG minimum, and what every TAP_* constant is built to. */
const MIN_PX = 44
/** Below this, iOS zooms the page in on focus and does not zoom back out. */
const MIN_FONT_PX = 16

// The phone-first routes. Deliberately a list, not a crawl: these are the
// surfaces someone actually holds a phone in front of.
const ROUTES = [
  '/dashboard/reports/guard',
  '/dashboard/reports/guard/soundoff',
  '/dashboard/reports/guard/soundoff/new',
  '/dashboard/reports/guard/uir',
  '/dashboard/reports/guard/uir/new',
  '/dashboard/reports/securityassistant/soundoff',
  '/dashboard/reports/securityassistant/uir',
  '/dashboard/reports/securityassistant/uir/approved',
  '/dashboard/reports/securityassistant/critical-incident/new',
  '/dashboard/reports/securityassistant/inspection/det/new',
]

/**
 * The same list surfaces again, pinned to their TABLE view.
 *
 * The routes above measure whichever layout the page happens to settle into,
 * and on a `useTableView` surface that is decided by a race: the hook SSRs
 * `'table'`, then an effect reads `localStorage` and falls back to `'cards'`
 * under 768px. Which one `measureWhenSettled` catches depends on how fast the
 * runner is — that is precisely how main shipped 12 short sort headers that
 * measured clean on a warm laptop and red in CI, from the same commit.
 *
 * A table on these pages is not a desktop-only artefact to be filtered out.
 * `ViewToggle` lets a phone choose it, the choice persists per-surface in
 * `localStorage`, and the SSR first paint is the table for everyone. So seed
 * the preference the same way a returning user's browser would and measure the
 * table DELIBERATELY, instead of hoping the race lands on it.
 *
 * Keys are `useTableView`'s own storage keys — grep `useTableView(` to add a
 * surface. A key that stops matching makes the case measure the CARD view and
 * quietly duplicate the plain route above; the `expect` selector below is what
 * turns that into a failure instead of a vacuous pass.
 *
 * 🚨 A page needs ROWS for this to mean anything. `/…/guard/uir` renders its
 * table only when the signed-in user has UIRs, and the whole suite runs as the
 * admin — so before section 8 of `e2e/fixtures/seed-db.mjs` seeded one, that
 * route rendered "No UIRs submitted yet." and BOTH its cases measured an empty
 * Card. The two SA queues render their `<thead>` regardless (the empty message
 * is a `<tbody>` row), which is why the 12 short sort headers PR #972 fixed
 * were visible to CI at all.
 */
const TABLE_VIEW_ROUTES: { route: string; storageKey: string }[] = [
  { route: '/dashboard/reports/guard/uir', storageKey: 'ewGuardUirView' },
  { route: '/dashboard/reports/securityassistant/uir', storageKey: 'ewUirQueueView' },
  { route: '/dashboard/reports/securityassistant/uir/approved', storageKey: 'ewApprovedUirView' },
]

/**
 * Admin queue TOOLBARS, and the popovers their triggers open.
 *
 * A third shape, because neither list above could ever have caught what this
 * group exists for. The routes above are the phone-first portals; these are
 * admin pages. And the controls at issue do not exist until a thumb has already
 * tapped something — `ColumnControls` / `SavedViews` render their panel only
 * while `open`, so a page-load measurement sees the trigger and nothing else.
 *
 * That gap is why the shared queue toolbar shipped a 34px trigger to ~10 admin
 * pages plus the two SA client Dashboards: `npm run lint:tap` did not cover the
 * files, and this suite did not visit the routes. Worse, the first fix here
 * measured clean under the static guard while still rendering a 32px row — the
 * row carried `min-h-[44px]` and the LABEL inside it (the element that actually
 * forwards a tap to the checkbox) stretched only to the row's content box,
 * 44px minus `py-1.5`. Only a rendered measurement says that out loud.
 *
 * 🚨 Scoped to the panel, NOT the page. These admin pages are full of unswept
 * dense-table controls; measuring the whole document would report dozens of
 * findings that this sweep never claimed to fix, and the signal would be
 * useless. `scope` is the panel; the trigger itself is asserted separately.
 */
const TOOLBAR_POPOVER_ROUTES: { route: string; trigger: string; what: string }[] = [
  {
    route: '/dashboard/admin/audit-log',
    trigger: 'button[title="Show / hide columns and row density"]',
    what: 'ColumnControls',
  },
  {
    route: '/dashboard/admin/deployment/guard-movement',
    trigger: 'button[title="Show / hide columns and row density"]',
    what: 'ColumnControls (via QueuePageShell)',
  },
  {
    route: '/dashboard/admin/deployment/guard-movement',
    trigger: 'button[title="Saved filter views"]',
    what: 'SavedViews (via QueuePageShell)',
  },
]

type Finding = {
  tag: string
  type: string
  h: number
  w: number
  font: number
  cls: string
  text: string
  reason: 'short' | 'font'
}

/**
 * Navigate and wait for the page to be genuinely rendered.
 *
 * NOT `waitUntil: 'networkidle'`. `npm run dev` holds an HMR websocket open for
 * the life of the page, so the network NEVER goes idle and every navigation
 * "times out" against a page that loaded fine seconds ago. Wait for real
 * content instead.
 */
async function open(page: Page, route: string) {
  await page.goto(route, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('main, form, table, h1', { state: 'attached' })
  await page.waitForLoadState('load')
}

/**
 * Measure repeatedly until two consecutive samples agree.
 *
 * A fixed sleep is not enough here, and the reason is specific: `useTableView`
 * initialises to `'table'` so SSR and the first client render match, then flips
 * to `'cards'` in an effect once it can read `matchMedia`. Measure inside that
 * window and you measure the DESKTOP table on a phone — which is how this suite
 * first "found" 50 short controls in a table the phone never actually shows.
 * Any hydration-driven layout swap has the same shape, so wait for the page to
 * stop changing rather than guessing how long it takes.
 *
 * 🚨 What this does NOT do — and cannot: it does not wait for hydration. A page
 * that has not hydrated yet is *also* stable, so two consecutive samples agree
 * and this returns the SERVER-RENDERED DOM. That is not a bug to paper over
 * with a longer wait; it is why both states have to be clean:
 *
 *   • This is exactly what main's first red was. `/…/securityassistant/uir`
 *     reported 12 short sort headers under the dedicated tap-smoke workflow and
 *     zero on a warm local machine, from identical code — the CI runner simply
 *     had not reached the cards flip when the samples agreed. Same commit, same
 *     browser, different answer: the finding is real, its presence is a race.
 *   • So a control is in scope if it is short in EITHER state. The server-
 *     rendered first paint is a real frame a real thumb can land on, and on
 *     these surfaces the table is not desktop-only anyway — `ViewToggle` lets a
 *     phone choose it.
 *
 * To see the server-rendered half deterministically, block the app's own script
 * chunks and load the route: `context.route('**\/_next/static/**', r =>
 * /\.js(\?|$)/.test(r.request().url()) ? r.abort() : r.continue())`. Note
 * `javaScriptEnabled: false` does NOT work for this — it also disables
 * `page.evaluate`, so the measurement returns nothing and every route "passes".
 */
async function measureWhenSettled(page: Page, scope?: string): Promise<Finding[]> {
  let prev = JSON.stringify(await measure(page, scope))
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(500)
    const next = JSON.stringify(await measure(page, scope))
    if (next === prev) return JSON.parse(next)
    prev = next
  }
  return JSON.parse(prev)
}

/**
 * `scope` limits the scan to one subtree — used by TOOLBAR_POPOVER_ROUTES so an
 * admin page's unswept dense tables don't drown the popover's own findings.
 * A scope that matches nothing throws rather than returning [], because "no
 * root" and "a clean root" are the same empty array and only one of them is
 * good news.
 */
async function measure(page: Page, scope?: string): Promise<Finding[]> {
  return page.evaluate(
    ({ MIN_PX, MIN_FONT_PX, scope }) => {
      const out: Finding[] = []
      const SEL = 'input,select,textarea,button,a,[role="button"],[role="option"]'
      const root: ParentNode | null = scope ? document.querySelector(scope) : document
      if (!root) throw new Error(`tap-target scope matched nothing: ${scope}`)

      /** Does an ancestor paint a >=44px transparent hit area over this? */
      const hasSlop = (el: Element) => {
        let n: Element | null = el
        for (let i = 0; i < 3 && n; i++, n = n.parentElement) {
          const b = getComputedStyle(n, '::before')
          if (b.content !== 'none' && parseFloat(b.height) >= MIN_PX && parseFloat(b.width) >= MIN_PX) {
            return true
          }
        }
        return false
      }

      /** Is the real target a wrapping <label> that IS big enough? */
      const labelIsTarget = (el: Element) => {
        const l = el.closest('label')
        if (!l) return false
        const r = l.getBoundingClientRect()
        return r.height >= MIN_PX || hasSlop(l)
      }

      for (const el of Array.from(root.querySelectorAll(SEL))) {
        // Runtime twin of the source `tap-ok:` comment. A comment is invisible
        // to a rendered page, so a control that is deliberately small — an
        // iOS-style toggle switch whose whole metaphor is its fixed w-10 h-6,
        // a dense `<td>` action whose card-view copy is the grown one — needs a
        // marker that survives into the DOM. `data-tap-ok="<reason>"` also
        // satisfies `npm run lint:tap`, so one attribute answers both guards
        // and `grep tap-ok` still finds every exception.
        if ((el.getAttribute('data-tap-ok') ?? '').trim() !== '') continue
        if (el.closest('[data-tap-ok]')) continue
        const r = el.getBoundingClientRect()
        // Filter by zero AREA, not by the element's own `display`. A
        // `hidden lg:block` desktop grid is display:block on its own element —
        // filtering on display reports hundreds of 0px phantoms from a table
        // the phone never shows.
        if (r.width === 0 || r.height === 0) continue

        const tag = el.tagName.toLowerCase()
        const type = el.getAttribute('type') ?? ''
        const cs = getComputedStyle(el)
        if (tag === 'input' && type === 'hidden') continue
        // A visually-hidden control whose <label> is the real target.
        if (r.height <= 2 || r.width <= 2) continue

        const cls = (el.getAttribute('class') ?? '').slice(0, 110)
        const text = (el.textContent ?? '').trim().slice(0, 40)
        const font = parseFloat(cs.fontSize)

        if (r.height < MIN_PX && !hasSlop(el) && !labelIsTarget(el)) {
          out.push({ tag, type, h: Math.round(r.height), w: Math.round(r.width), font, cls, text, reason: 'short' })
          continue
        }
        // Text-entry fields only: a checkbox / radio / file / button input has
        // nothing to type into, so iOS never zooms for it.
        const typesThatZoom = ['', 'text', 'search', 'email', 'tel', 'url', 'password', 'number', 'date', 'time', 'datetime-local', 'month', 'week']
        const zoomable = (tag === 'input' && typesThatZoom.includes(type)) || tag === 'textarea'
        if (zoomable && font < MIN_FONT_PX) {
          out.push({ tag, type, h: Math.round(r.height), w: Math.round(r.width), font, cls, text, reason: 'font' })
        }
      }
      return out
    },
    { MIN_PX, MIN_FONT_PX, scope },
  )
}

function render(route: string, findings: Finding[]) {
  return [
    `${route} — ${findings.length} control(s) a thumb cannot reliably hit:`,
    ...findings.map((f) =>
      f.reason === 'short'
        ? `  ${f.h}px high  <${f.tag}${f.type ? ' type=' + f.type : ''}> ${f.text ? `"${f.text}"` : ''}\n      ${f.cls}`
        : `  ${f.font}px font  <${f.tag}${f.type ? ' type=' + f.type : ''}> — iOS zooms in on focus and stays zoomed\n      ${f.cls}`,
    ),
    '',
    'Fix with the constant from lib/ui/tap-target.ts that matches THIS page:',
    '  <button>/<a>/<input>/<textarea> → TAP_ALWAYS / TAP_SM / TAP_MD / TAP_LG',
    '  <select>                        → TAP_SELECT_* (h-11; min-height is a NO-OP in WebKit)',
    '  a control in a dense row that must not grow → TAP_SLOP_* on a wrapping <label>',
    '  a field under 16px              → text-base md:text-sm',
    'A control that is deliberately small marks itself in the DOM:',
    '  data-tap-ok="<reason>"   (also satisfies npm run lint:tap)',
  ].join('\n')
}

test.describe('44px touch targets (WebKit, iPhone 13)', () => {
  for (const route of ROUTES) {
    test(`no short controls on ${route}`, async ({ page }) => {
      await open(page, route)
      // A route that bounced is INCONCLUSIVE, not a pass — silently measuring
      // the login page and reporting zero findings is the failure mode this
      // whole suite exists to avoid.
      expect(new URL(page.url()).pathname, `${route} did not render (redirected)`).toBe(route)

      const findings = await measureWhenSettled(page)
      expect(findings, render(route, findings)).toEqual([])
    })
  }

  for (const { route, storageKey } of TABLE_VIEW_ROUTES) {
    test(`no short controls on ${route} in TABLE view`, async ({ page }) => {
      // Before the first navigation, so the hook's mount effect reads it.
      await page.addInitScript((key) => {
        try { localStorage.setItem(key, 'table') } catch { /* private mode */ }
      }, storageKey)

      await open(page, route)
      expect(new URL(page.url()).pathname, `${route} did not render (redirected)`).toBe(route)

      // Positive control, and the whole reason this case is separate from the
      // one above: "0 findings" against a CARD list would pass just as happily
      // as "0 findings against a swept table". A visible <table> is the proof
      // that the seed took and that a table was what got measured. `visible`
      // rather than `attached` because the card/table pair keeps both in the
      // DOM — one of them is `display:none`.
      await expect(
        page.locator('table').first(),
        `${route}: seeding ${storageKey}='table' did not produce a visible table — `
          + 'the storage key has probably drifted, and this case is measuring the card view',
      ).toBeVisible()

      const findings = await measureWhenSettled(page)
      expect(findings, render(`${route} (table view)`, findings)).toEqual([])
    })
  }

  for (const { route, trigger, what } of TOOLBAR_POPOVER_ROUTES) {
    test(`no short controls in ${what} on ${route}`, async ({ page }) => {
      await open(page, route)
      expect(new URL(page.url()).pathname, `${route} did not render (redirected)`).toBe(route)

      // The trigger is a target in its own right, and it is the positive
      // control for everything below: if it is missing, the toolbar did not
      // render and an empty popover scan would "pass" against nothing.
      const btn = page.locator(trigger).first()
      await expect(
        btn,
        `${route}: no ${what} trigger — the toolbar did not render, so this case would measure nothing`,
      ).toBeVisible()
      const triggerBox = await btn.boundingBox()
      expect(
        Math.round(triggerBox!.height),
        `${route}: the ${what} trigger is ${triggerBox!.height}px, under the ${MIN_PX}px minimum`,
      ).toBeGreaterThanOrEqual(MIN_PX)

      // Open it. The panel is the trigger's sibling inside the shared
      // `relative` wrapper both components use.
      await btn.click()
      const scope = `div.relative:has(> ${trigger}) > div.absolute`
      await expect(
        page.locator(scope),
        `${route}: ${what} did not open a panel at \`${scope}\` — the popover markup has drifted`,
      ).toBeVisible()

      // SavedViews lazy-loads over a server action and renders a bare
      // "Loading…" paragraph until it resolves. Measuring THAT reports a
      // spotless empty panel, so wait for the form that only exists once
      // loaded before believing a clean result.
      if (trigger.includes('Saved filter views')) {
        await expect(page.locator(`${scope} input[type="text"]`)).toBeVisible({ timeout: 20_000 })
      }

      const findings = await measureWhenSettled(page, scope)
      expect(findings, render(`${route} — ${what} popover`, findings)).toEqual([])
    })
  }
})
