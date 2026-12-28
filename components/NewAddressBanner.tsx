'use client'

// components/NewAddressBanner.tsx
//
// Moves a guard who opened EagleWatch at the old address (eaglewatch.vercel.app)
// to ewiapp.eaglewatch.ph (issue #2087 phase 2; auto-move #397). A phone keeps its
// sign-in, unsent offline reports and form drafts PER ADDRESS, so the banner is
// only ever shown, and the tab only ever moved, when nothing is waiting on this phone:
//   - the page is on eaglewatch.vercel.app (nothing on ewiapp, previews, localhost);
//   - the route is a landing page (SAFE_PATHS), never a form-entry page: "no draft key" does
//     not prove an open form is clean (unsaved fields, failed or debounced draft writes);
//   - the phone is online (a sign-in at the new address needs a connection);
//   - the offline queue was read successfully (listQueueChecked().ok) and every row in it is
//     'noted' (the only state that owes nothing: pending, sending and failed rows still hold
//     the report and its photos, which the new address cannot see);
//   - no live form draft exists under any account (`ew:draft:v1:` prefix, shared phones). A key
//     whose envelope parses and is older than the 7-day draft TTL is dead and ignored; a value
//     that cannot be parsed still counts as a draft;
//   - the guard has not tapped "Later" in the last 3 days.
// Any check that throws or reports a failed read (storage blocked, private mode, IndexedDB
// unavailable) hides it: when we cannot see what is waiting we must not send the guard anywhere.
// It re-checks on draft / queue changes, `online` / `offline`, a cross-tab `storage` event and
// when the tab becomes visible, so it disappears the moment a draft appears or a report is
// queued, and returns once the queue is sent.
//
// AUTO-MOVE (#397): in a plain browser tab the banner says it is moving and, after AUTO_MOVE_DELAY_MS,
// replaces the page with the identity check on the new address (lib/moved-address.ts: /dashboard/moved, which
// carries the same path and query, never the hash, plus a tag of this account). "Switch now" goes there too: a
// phone still signed in there as someone else is asked before it continues. No auto-move when any of
// these hold; the guard then gets the plain banner with its link:
//   - installed copy: its icon keeps opening the old address, and on iPhone the sign-in would happen in
//     an in-app view the browser does not share, so the guard would be stranded;
//   - in-app browser (Messenger, Facebook…): Google refuses sign-in there;
//   - `autoMove` is false (an admin using View as);
//   - the sign-in cookie no longer names the account the page was rendered for (`accountId`), or cannot be read;
//   - already moved in the last 3 days (NEW_ADDRESS_MOVED_KEY, stored on the old address): a guard who
//     comes back, for example unable to sign in, can keep working instead of looping.
// Any re-check (the events above, a route change, the tab hidden) cancels the wait; a clean one starts a
// fresh wait. When it ends every gate is read again, an open dialog restarts it, and the new address must
// say it is healthy (/api/public/health answering 2xx). The move is stamped first; if the stamp cannot be read back there is no move. Any failure = no move.
// Installed (standalone) copies get different steps: "Switch now" opens the new address in the
// app's own out-of-scope view, so the steps say to choose Open in Chrome / Safari there, sign in in
// the browser, and add the home-screen icon from it.
// Mounted in app/dashboard/layout.tsx.

import { useCallback, useEffect, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import { useGuardLang, type GuardLang } from '@/lib/guard-lang'
import { EWIAPP_HOST, appHostLabel } from '@/lib/app-host'
import { movedUrl } from '@/lib/moved-address'
import { detectInAppBrowser } from '@/lib/in-app-browser'
import { DEFAULT_TTL_MS, DRAFT_PREFIX, subscribeDraftChange } from '@/lib/forms/draft-storage'
import { localSessionUser } from '@/lib/offline/local-session'
import { listQueueChecked, subscribeQueueChange } from '@/lib/offline/queue'
import { readStorage, writeStorage } from '@/lib/safe-storage'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export const NEW_ADDRESS_DISMISSED_KEY = 'ew-new-address-dismissed-at'
/** After "Later" the banner stays away this long, then comes back (it must keep nudging until the hand-off).
 *  Also how long after an auto-move the tab is left alone. */
export const NEW_ADDRESS_SNOOZE_MS = 3 * 24 * 60 * 60 * 1000
export const NEW_ADDRESS_MOVED_KEY = 'ew-new-address-moved-at'
export const AUTO_MOVE_DELAY_MS = 10_000
const PROBE_TIMEOUT_MS = 5_000
/** An open dialog may hold input. The PWA install banner (components/pwa/InstallPrompt.tsx) is a bare
 *  role="dialog" that is always-on chrome, so it does not count. */
const OPEN_DIALOG_SELECTOR = '[role="alertdialog"], [role="dialog"]:not([data-install-prompt])'

/**
 * Routes the banner may show on: landing / list pages with no form on them. Everything else
 * under /dashboard (anything `/new`, `/[id]` edit or revise, exams, filing and check-in
 * pages) can hold unsaved input that a draft key does not reflect (fields the draft hook
 * excludes, a failed write, the 500 ms debounce), and the link leaves for another origin in
 * the same tab. Exact match (a trailing slash is ignored).
 *
 * /dashboard itself only redirects, and not always to the role home: it goes to the user's stored
 * default landing page first (lib/settings/landing-options.ts, resolveLandingPath), and an installed
 * app starts at /dashboard. So every form-free landing option is listed, each checked by reading
 * its page:
 *   IN   guard home, supervisors portal, SA home: the role homes (the fallback landing);
 *   IN   /dashboard/reports/guard/soundoff: history list, filters, draft-resume pill, bulk select;
 *   IN   /dashboard/reports/securityassistant/soundoff: dashboard list, search, date filters, bulk
 *        select, a delete confirm and a draft-resume pill; no entry form (a live draft already
 *        hides the banner through hasAnyDraft);
 *   IN   /dashboard/notifications: an inbox list and a mark-all-read button (also the fallback
 *        landing for users with no guard, SA or supervisor role);
 *   OUT  the admin landings (guard movement, guard requests, employees, detachments, manhour):
 *        admin tools with edit dialogs, upload forms and inline editors on the page, and not the
 *        guards this nudge is for.
 * /dashboard is kept only for the instant before its redirect lands (the layout stays mounted); the
 * admin home (/dashboard/admin) is an admin page and is not listed.
 */
const SAFE_PATHS: ReadonlySet<string> = new Set([
  '/dashboard',
  '/dashboard/reports/guard',
  '/dashboard/supervisors-portal',
  '/dashboard/reports/securityassistant',
  '/dashboard/reports/guard/soundoff',
  '/dashboard/reports/securityassistant/soundoff',
  '/dashboard/notifications',
])

function onSafePath(pathname: string | null): boolean {
  if (!pathname) return false
  const p = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
  return SAFE_PATHS.has(p)
}

/** Installed app (display-mode standalone, or iOS `navigator.standalone`); matches components/pwa/InstallPrompt.tsx. */
function isStandalone(): boolean {
  try {
    if (window.matchMedia('(display-mode: standalone)').matches) return true
  } catch {
    /* no matchMedia: fall through to the iOS flag */
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (navigator as any).standalone === true
}

/**
 * Any LIVE draft key, any account. A key whose envelope parses and whose savedAt is past the draft TTL
 * is dead (readDraft would discard it; nothing sweeps it) and is ignored so it cannot hide the banner
 * forever. A value that does not parse still counts. Storage that cannot be read counts as "a draft
 * may exist", so the banner hides.
 */
function hasAnyDraft(): boolean {
  try {
    const ls = window.localStorage
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i)
      if (!k || !k.startsWith(DRAFT_PREFIX)) continue
      if (isExpiredEnvelope(ls.getItem(k))) continue
      return true
    }
    return false
  } catch {
    return true
  }
}

function isExpiredEnvelope(raw: string | null): boolean {
  if (!raw) return false
  try {
    const parsed = JSON.parse(raw) as { savedAt?: unknown } | null
    return parsed !== null && typeof parsed === 'object' &&
      typeof parsed.savedAt === 'number' && Date.now() - parsed.savedAt > DEFAULT_TTL_MS
  } catch {
    return false
  }
}

/** The browser reports no connection; a sign-in at the new address needs one. */
function isOffline(): boolean {
  return navigator.onLine === false
}

/** A time stored under `key` less than NEW_ADDRESS_SNOOZE_MS ago. */
function stampedRecently(key: string): boolean {
  const raw = readStorage(key)
  if (raw === null) return false
  const at = Number(raw)
  if (!Number.isFinite(at)) return false
  const age = Date.now() - at
  // A stored time in the future (clock changed) is treated as "stamped just now" only up to the snooze length.
  return age < NEW_ADDRESS_SNOOZE_MS && age > -NEW_ADDRESS_SNOOZE_MS
}

/** Every gate that needs no await, except the route (the render and the move check it). `later` = "Later" tapped this load. */
function phoneIsQuiet(later: boolean): boolean {
  return appHostLabel(window.location.hostname) === 'vercel' && !isOffline() &&
    !later && !stampedRecently(NEW_ADDRESS_DISMISSED_KEY) && !hasAnyDraft()
}

/** The auth cookie still names the account this page was rendered for. Another window can change it. */
function cookieStillNames(accountId: string | null): boolean {
  const session = localSessionUser()
  return accountId !== null && session.kind === 'user' && session.id === accountId
}

/** An unreadable queue (the helper reports it, it does not throw) owes. So does every row except 'noted':
 *  it still holds a report or photos (pending, sending, failed, or stale-failed). */
async function queueOwes(): Promise<boolean> {
  const q = await listQueueChecked()
  return !q.ok || q.rows.some((r) => r.status !== 'noted')
}

/** Whether the new address says it is healthy (database and sign-in up). The route allows the old address
 *  (CORS), so the status is readable: anything but a 2xx, an unreadable reply or the timeout says no. The
 *  endpoint is rate limited per IP, so this runs only when a wait ends. */
async function newAddressHealthy(): Promise<boolean> {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), PROBE_TIMEOUT_MS)
  try {
    const res = await fetch(`https://${EWIAPP_HOST}/api/public/health`, {
      mode: 'cors', cache: 'no-store', credentials: 'omit', signal: abort.signal,
    })
    return res.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

const COPY: Record<GuardLang, {
  title: string
  body: string
  movingBody: string
  sharedPhone: string
  go: string
  later: string
  laterLabel: string
  howTo: string
  android: string
  iphone: string
  remove: string
  standaloneBody: string
  standaloneTap: string
  standaloneOpen: string
  standaloneSignIn: string
  standaloneAdd: string
}> = {
  en: {
    title: 'EagleWatch has a new address',
    body: 'Tap to switch — you will sign in once with Google. Then add the new page to your home screen and remove the old icon.',
    movingBody: 'Taking you there in a few seconds. You will sign in once with Google, and your phone may ask again to allow the camera and location. Then add the new page to your home screen and remove the old icon.',
    sharedPhone: 'On a shared phone, sign out here too when you are done.',
    go: 'Switch now',
    later: 'Later',
    laterLabel: 'Remind me about the new address later',
    howTo: 'How to add to home screen',
    android: 'Android (Chrome): tap the menu ⋮, then “Add to Home screen”.',
    iphone: 'iPhone (Safari): tap Share, then “Add to Home Screen”.',
    remove: 'Then press and hold the old EagleWatch icon and remove it.',
    standaloneBody: 'To switch, tap Switch now, open the page in your browser, sign in with Google, then add it to your home screen and remove this old icon.',
    standaloneTap: 'Tap “Switch now”.',
    standaloneOpen: 'In the screen that opens, choose “Open in Chrome” (Android: menu ⋮) or the Safari button, the little compass (iPhone).',
    standaloneSignIn: 'Sign in there with Google.',
    standaloneAdd: 'In that browser, add it to your home screen (Chrome: menu ⋮, “Add to Home screen”; Safari: Share, “Add to Home Screen”).',
  },
  tl: {
    title: 'May bagong address na ang EagleWatch',
    body: 'I-tap para lumipat — isang beses ka lang mag-sign in gamit ang Google. Pagkatapos, idagdag ang bagong page sa home screen at alisin ang lumang icon.',
    movingBody: 'Dadalhin ka namin doon sa loob ng ilang segundo. Isang beses ka lang mag-sign in gamit ang Google, at baka magtanong ulit ang phone mo para sa camera at location. Pagkatapos, idagdag ang bagong page sa home screen at alisin ang lumang icon.',
    sharedPhone: 'Kung shared ang phone, mag-sign out ka rin dito kapag tapos ka na.',
    go: 'Lumipat na',
    later: 'Mamaya na',
    laterLabel: 'Ipaalala ulit ang bagong address mamaya',
    howTo: 'Paano idagdag sa home screen',
    android: 'Android (Chrome): i-tap ang menu ⋮, tapos “Add to Home screen”.',
    iphone: 'iPhone (Safari): i-tap ang Share, tapos “Add to Home Screen”.',
    remove: 'Pagkatapos, pindutin nang matagal ang lumang icon ng EagleWatch at alisin ito.',
    standaloneBody: 'Para lumipat, i-tap ang Lumipat na, buksan ang page sa browser, mag-sign in gamit ang Google, tapos idagdag sa home screen at alisin ang lumang icon na ito.',
    standaloneTap: 'I-tap ang “Lumipat na”.',
    standaloneOpen: 'Sa screen na bubukas, piliin ang “Open in Chrome” (Android: menu ⋮) o ang Safari button, yung maliit na compass (iPhone).',
    standaloneSignIn: 'Mag-sign in doon gamit ang Google.',
    standaloneAdd: 'Sa browser na iyon, idagdag sa home screen (Chrome: menu ⋮, “Add to Home screen”; Safari: Share, “Add to Home Screen”).',
  },
}

/** `autoMove` false (an admin using View as) keeps the banner but never navigates by itself. `accountId` is the
 *  account the layout rendered for, `accountTag` its lib/auth/account-tag value. */
export function NewAddressBanner({ autoMove, accountId, accountTag }: {
  autoMove: boolean
  accountId: string | null
  accountTag: string | null
}) {
  const lang = useGuardLang()
  const pathname = usePathname()
  const [show, setShow] = useState(false)
  const [standalone, setStandalone] = useState(false)
  // A move is pending (the banner says so).
  const [moving, setMoving] = useState(false)
  // This phone already left within the snooze: the old address is still signed in, on purpose.
  const [movedBefore, setMovedBefore] = useState(false)
  // Newest check wins: an older one must neither show a banner a later check hid nor move the tab.
  const runId = useRef(0)
  // "Later" must hold even if the dismissal could not be stored (storage write dropped).
  const dismissedNow = useRef(false)

  const mayMove = useCallback(() => (
    autoMove && accountTag !== null && !isStandalone() && !detectInAppBrowser(navigator.userAgent || '').blocked &&
    !stampedRecently(NEW_ADDRESS_MOVED_KEY) && document.visibilityState === 'visible' &&
    onSafePath(pathname) && onSafePath(window.location.pathname) && cookieStillNames(accountId)
  ), [autoMove, pathname, accountId, accountTag])

  /** The wait for run `id` is over: check everything again, then leave. A newer run makes this one do nothing. */
  const move = useCallback(async function attempt(id: number) {
    const stale = () => id !== runId.current
    const waitAgain = () => { setTimeout(() => { void attempt(id) }, AUTO_MOVE_DELAY_MS) }
    const dialogOpen = () => document.querySelector(OPEN_DIALOG_SELECTOR) !== null
    const hide = () => { setShow(false); setMoving(false) }
    if (stale()) return
    try {
      if (!phoneIsQuiet(dismissedNow.current)) { hide(); return }
      if (!mayMove()) { setMoving(false); return }
      if (dialogOpen()) { waitAgain(); return }
      const healthy = await newAddressHealthy()
      if (stale()) return
      if (!healthy) { setMoving(false); return }
      // The queue is read AFTER the probe: another tab's report may have no event to announce it, so this read
      // is the last await before leaving.
      const owes = await queueOwes()
      if (stale()) return
      if (owes) { hide(); return }
      // Read the synchronous gates again after the awaits. Nothing async from here to replace().
      if (!phoneIsQuiet(dismissedNow.current)) { hide(); return }
      if (!mayMove()) { setMoving(false); return }
      if (dialogOpen()) { waitAgain(); return }
      const stamp = String(Date.now())
      writeStorage(NEW_ADDRESS_MOVED_KEY, stamp)
      // Without the stamp we cannot rule out a loop.
      if (readStorage(NEW_ADDRESS_MOVED_KEY) !== stamp) { setMoving(false); return }
      window.location.replace(movedUrl(window.location.pathname, window.location.search, accountTag))
    } catch {
      if (!stale()) setMoving(false)
    }
  }, [mayMove, accountTag])

  const evaluate = useCallback(async () => {
    // A new run cancels any pending wait; a clean result below starts a fresh one.
    const id = ++runId.current
    const stale = () => id !== runId.current
    const hide = () => { setShow(false); setMoving(false) }
    try {
      if (!phoneIsQuiet(dismissedNow.current)) { hide(); return }
      // Not shown while the check runs; only a clean result shows it.
      const owes = await queueOwes()
      if (stale()) return
      // Re-read the synchronous gates: a draft may have appeared while IndexedDB answered.
      if (owes || !phoneIsQuiet(dismissedNow.current)) { hide(); return }
      const next = mayMove()
      setStandalone(isStandalone())
      setMovedBefore(stampedRecently(NEW_ADDRESS_MOVED_KEY))
      setShow(true)
      setMoving(next)
      if (next) setTimeout(() => { void move(id) }, AUTO_MOVE_DELAY_MS)
    } catch {
      if (!stale()) hide()
    }
  }, [mayMove, move])

  useEffect(() => {
    // The cleanup bumps the counter so a check still in flight cannot show the banner after unmount.
    const run = runId
    void evaluate()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') { void evaluate(); return }
      run.current++
      setMoving(false)
    }
    const onChange = () => { void evaluate() }
    const unsubDraft = subscribeDraftChange(onChange)
    const unsubQueue = subscribeQueueChange(onChange)
    window.addEventListener('online', onChange)
    window.addEventListener('offline', onChange)
    window.addEventListener('storage', onChange)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      run.current++
      unsubDraft()
      unsubQueue()
      window.removeEventListener('online', onChange)
      window.removeEventListener('offline', onChange)
      window.removeEventListener('storage', onChange)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [evaluate])

  if (!show || !onSafePath(pathname)) return null
  const t = COPY[lang]
  const target = () => movedUrl(window.location.pathname, window.location.search, accountTag)

  function dismiss() {
    dismissedNow.current = true
    writeStorage(NEW_ADDRESS_DISMISSED_KEY, String(Date.now()))
    runId.current++
    setShow(false)
  }

  /** The guard is leaving by the link: counts as the move, so coming Back does not send them off again. */
  function switchNow(e: React.MouseEvent<HTMLAnchorElement>) {
    // The query may have changed since the last render (shallow URL updates).
    e.currentTarget.href = target()
    writeStorage(NEW_ADDRESS_MOVED_KEY, String(Date.now()))
    runId.current++
    setMoving(false)
  }

  return (
    <div
      role="status"
      className="border-b border-amber-300 bg-amber-50 px-4 py-2 text-xs font-medium text-amber-900"
    >
      <p className="font-semibold">{t.title}</p>
      <p className="mt-0.5">{moving ? t.movingBody : standalone ? t.standaloneBody : t.body}</p>
      {movedBefore && !moving && <p className="mt-0.5">{t.sharedPhone}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {/* A plain link, same tab, for a guard who will not wait (or is not auto-moved). Installed copies
            keep it same-tab too (nothing else in the app opens external links with target=_blank). From an
            installed app that link lands in an in-app view, not the browser, so the standalone steps below
            tell the guard to tap it, choose Open in Chrome / Safari from that screen, and sign in and add
            the home-screen icon from the browser. */}
        <a
          href={target()}
          onClick={switchNow}
          className={cn(TAP_MD, 'inline-flex items-center rounded bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700')}
        >
          {t.go}
        </a>
        <button
          type="button"
          onClick={dismiss}
          aria-label={t.laterLabel}
          className={cn(TAP_MD, 'shrink-0 rounded px-2 py-1 font-semibold underline underline-offset-2 hover:bg-amber-100')}
        >
          {t.later}
        </button>
      </div>
      <details className="mt-1">
        <summary className={cn(TAP_MD, 'flex cursor-pointer list-none items-center font-medium underline underline-offset-2')}>{t.howTo}</summary>
        <ol className="mt-1 list-decimal list-inside space-y-1 pl-1 font-normal text-amber-800">
          {standalone ? (
            <>
              <li>{t.standaloneTap}</li>
              <li>{t.standaloneOpen}</li>
              <li>{t.standaloneSignIn}</li>
              <li>{t.standaloneAdd}</li>
            </>
          ) : (
            <>
              <li>{t.android}</li>
              <li>{t.iphone}</li>
            </>
          )}
          <li>{t.remove}</li>
        </ol>
      </details>
    </div>
  )
}

export default NewAddressBanner
