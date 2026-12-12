// lib/monitoring/layout-overflow.ts
//
// Finds — and reports — whatever makes a page wider than the window.
//
// ── WHY ────────────────────────────────────────────────────────────────────
// A supervisor's Supervisors Portal home opened scrolled ~500px sideways: the
// header cut off mid-bar, the cards' left halves behind the sidebar, a
// horizontal scrollbar on the whole page (2026-10-06). The cause was a single
// invisible 1px element — TabBadge's sr-only label escaping the tab strip's
// scroller — and it only appeared for accounts with unread notifications,
// which is why the seeded supervisor never showed it. Nothing on screen
// pointed at it; only an element-by-element scan did. The portal now also
// clips horizontal overflow (app/dashboard/supervisors-portal/layout.tsx),
// which hides the NEXT such bug from the user — and from us. This reports it
// instead: Sentry names the element.
//
// ── WHAT IS SENT ───────────────────────────────────────────────────────────
// Element PATHS only (tag#id.class × 6 levels) plus geometry. Never
// innerText: the culprit is likely a card full of guard names.
//
// ── DEDUPE ─────────────────────────────────────────────────────────────────
// One report per pathname per page load (module-level, like
// report-storage-blocked.ts — no storage needed).

import { captureExceptionLazy } from './sentry-lazy'

export type OverflowCulprit = {
  /** `main#main-content > div.mx-auto.w-full > …` — tags, ids, ≤3 classes. */
  path: string
  right: number
  width: number
  position: string
}

/** Overflow-x values that keep a child's overflow inside the element (it
 *  scrolls or is cut), so it can never widen the page. `clip` is deliberately
 *  absent: the portal's own guard clips, and what it clips is what we want. */
const CONTAINING_OVERFLOW = new Set(['auto', 'scroll', 'hidden'])

function describe(el: Element): string {
  const cls = typeof el.className === 'string'
    ? el.className.split(/\s+/).filter(Boolean).slice(0, 3).map((c) => '.' + c).join('')
    : ''
  return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + cls
}

function domPath(el: Element, depth = 6): string {
  const parts: string[] = []
  let cur: Element | null = el
  for (let i = 0; i < depth && cur && cur !== document.body; i++) {
    parts.unshift(describe(cur))
    cur = cur.parentElement
  }
  return parts.join(' > ')
}

/** Does this ancestor establish the containing block for an absolute child? */
function isContainingBlock(cs: CSSStyleDeclaration): boolean {
  return cs.position !== 'static' || (cs.transform !== '' && cs.transform !== 'none')
}

/**
 * True when something below <body> keeps this element's overflow from
 * widening the page: an x-scroller/hider that actually clips it, or a fixed
 * box. The subtle part is `position: absolute` — overflow only clips an
 * absolute element from its CONTAINING BLOCK outward, so a scroller between
 * it and its nearest positioned ancestor does not hold it. That is precisely
 * how an sr-only badge label inside the tab strip's scroller widened the
 * supervisors portal by 558px (TabBadge, 2026-10-06).
 */
function isContained(el: Element, viewportRight: number): boolean {
  const pos = getComputedStyle(el).position
  if (pos === 'fixed') return true
  let escaping = pos === 'absolute'
  for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
    const cs = getComputedStyle(a)
    if (escaping && isContainingBlock(cs)) escaping = false
    if (escaping) continue
    if (cs.position === 'fixed') return true
    if (CONTAINING_OVERFLOW.has(cs.overflowX) && a.getBoundingClientRect().right <= viewportRight + 1) return true
    // An absolute ancestor carries this element with it — judge from there.
    if (cs.position === 'absolute') escaping = true
  }
  return false
}

/**
 * The outermost elements that reach past the right edge of the viewport and
 * are not inside a scroller. `limit` caps the report, not the scan.
 */
export function findOverflowCulprits(root: Element, viewportRight: number, limit = 5): OverflowCulprit[] {
  const past = new Set<Element>()
  for (const el of Array.from(root.querySelectorAll('*'))) {
    const r = el.getBoundingClientRect()
    if (r.width === 0 && r.height === 0) continue
    if (r.right > viewportRight + 1) past.add(el)
  }
  // Containment first, THEN outermost: the escaping sr-only label sat inside a
  // badge that was itself past the edge but held by the scroller — pruning
  // children of "past" elements first would have discarded the real culprit.
  const loose = new Set([...past].filter((el) => !isContained(el, viewportRight)))
  const out: OverflowCulprit[] = []
  for (const el of loose) {
    // Outermost only: a wide card's every child also reaches past the edge.
    if (el.parentElement && loose.has(el.parentElement)) continue
    const r = el.getBoundingClientRect()
    out.push({
      path: domPath(el),
      right: Math.round(r.right),
      width: Math.round(r.width),
      position: getComputedStyle(el).position,
    })
    if (out.length >= limit) break
  }
  return out
}

const reportedPaths = new Set<string>()

/** Test-only: drop the once-per-pathname latch. */
export function _resetLayoutOverflowReportsForTests(): void {
  reportedPaths.clear()
}

/**
 * Scan the page and send one Sentry warning if anything sticks out past the
 * right edge. At most once per pathname per page load. NEVER throws.
 */
export function reportLayoutOverflow(surface: string): void {
  try {
    const pathname = window.location.pathname
    if (reportedPaths.has(pathname)) return
    const viewportRight = document.documentElement.clientWidth
    if (viewportRight <= 0) return // no real viewport (hidden or detached): everything would read as overflow
    const culprits = findOverflowCulprits(document.body, viewportRight)
    if (culprits.length === 0) return
    reportedPaths.add(pathname)
    // A synthetic Error so every occurrence groups into ONE issue; the detail
    // that varies lives in `extra`, never in the message (see
    // report-storage-blocked.ts for the same reasoning).
    const err = new Error('Page wider than the window')
    err.name = 'LayoutOverflow'
    void captureExceptionLazy(err, {
      level: 'warning',
      tags: { layout_overflow: 'true', surface },
      extra: {
        pathname,
        viewportWidth: viewportRight,
        documentScrollWidth: document.documentElement.scrollWidth,
        culprits,
      },
    })
  } catch {
    /* reporting must never break the page it is observing */
  }
}

const reportedCovers = new Set<string>()

/**
 * Things that are SUPPOSED to sit on top of the page, so a hit on one is not a
 * "covered control". Grounded in what the app renders (components/ui/*):
 *  - `[data-sonner-toaster]` — sonner's toast list (`<Toaster>` in the
 *    dashboard layout); toasts land top-center, right over the portal header.
 *  - `[data-radix-popper-content-wrapper]` — Radix Popper's positioning box
 *    around Popover / DropdownMenu / Select / Tooltip content (it is the
 *    portalled, `position: fixed` element that actually receives the hit).
 *  - `[role="dialog"]`, `[role="alertdialog"]` — Dialog / AlertDialog / Sheet
 *    content, and the mobile nav drawer (SidebarShell sets role while open).
 *  - `[data-slot$="-overlay"]` — the dim `fixed inset-0` layer behind
 *    dialog / alert-dialog / sheet (Radix gives the overlay no attribute of its
 *    own besides data-state; the slot names come from our ui wrappers).
 * vaul (drawer) is not a dependency, so its attributes are not listed.
 */
const DELIBERATE_OVERLAY =
  '[data-sonner-toaster],[data-radix-popper-content-wrapper],[role="dialog"],[role="alertdialog"],[data-slot$="-overlay"]'

/**
 * A modal is up and the control is deliberately inert: Radix marks everything
 * outside an open modal `aria-hidden` (+ `data-aria-hidden="true"`, via the
 * aria-hidden package), and the mobile nav drawer sets `aria-modal` while its
 * `fixed inset-0` scrim (a plain button, in no overlay) covers the page.
 */
function modalIsOpen(el: Element): boolean {
  return !!el.closest('[data-aria-hidden="true"]') || !!document.querySelector('[aria-modal="true"]')
}

/**
 * Report when a control is visually there but something else receives clicks
 * on it — an invisible box layered over it. Hit-tests the control's centre
 * once; at most one report per `label` + pathname per page load. NEVER throws.
 *
 * Ignores overlays that are meant to cover it — see DELIBERATE_OVERLAY.
 *
 * Wired to the portal's notification bell after a supervisor reported it
 * "not working when clicked" while it navigated fine for the test account —
 * the same unseen element that widened his page could be sitting on it.
 */
export function reportIfCovered(el: Element | null, label: string, surface: string): void {
  try {
    if (!el) return
    const key = `${label}|${window.location.pathname}`
    if (reportedCovers.has(key)) return
    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) return
    const x = r.left + r.width / 2
    const y = r.top + r.height / 2
    // Off-screen (scrolled away, or past the edge): nothing to hit-test.
    if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return
    const top = document.elementFromPoint(x, y)
    if (!top || el === top || el.contains(top)) return
    // Legitimately layered over the control (toast, popover, open modal). Skip
    // WITHOUT latching: a real invisible cover found on a later scan still reports.
    if (top.closest(DELIBERATE_OVERLAY) || modalIsOpen(el)) return
    reportedCovers.add(key)
    const err = new Error('Control covered by another element')
    err.name = 'HitTargetCovered'
    void captureExceptionLazy(err, {
      level: 'warning',
      tags: { hit_target_covered: label, surface },
      extra: { pathname: window.location.pathname, coveredBy: domPath(top), control: domPath(el) },
    })
  } catch {
    /* see reportLayoutOverflow */
  }
}

/** Test-only: drop the cover-report latch. */
export function _resetCoverReportsForTests(): void {
  reportedCovers.clear()
}
