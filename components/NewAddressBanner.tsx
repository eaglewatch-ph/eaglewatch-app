'use client'

// components/NewAddressBanner.tsx
//
// Nudges a guard who opened EagleWatch at the old address (eaglewatch.vercel.app)
// to switch to ewiapp.eaglewatch.ph (issue #2087, phase 2). A phone keeps its
// sign-in, unsent offline reports and form drafts PER ADDRESS, so the nudge is
// only ever shown when nothing is waiting on this phone:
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
// queued, and returns once the queue is sent. Never redirects: the guard taps a plain link.
// Installed (standalone) copies get different steps: "Switch now" opens the new address in the
// app's own out-of-scope view, so the steps say to choose Open in Chrome / Safari there, sign in in
// the browser, and add the home-screen icon from it.
// Mounted in app/dashboard/layout.tsx.

import { useCallback, useEffect, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import { useGuardLang, type GuardLang } from '@/lib/guard-lang'
import { EWIAPP_HOST, appHostLabel } from '@/lib/app-host'
import { DEFAULT_TTL_MS, DRAFT_PREFIX, subscribeDraftChange } from '@/lib/forms/draft-storage'
import { listQueueChecked, subscribeQueueChange } from '@/lib/offline/queue'
import { readStorage, writeStorage } from '@/lib/safe-storage'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export const NEW_ADDRESS_DISMISSED_KEY = 'ew-new-address-dismissed-at'
/** After "Later" the banner stays away this long, then comes back (it must keep nudging until the hand-off). */
export const NEW_ADDRESS_SNOOZE_MS = 3 * 24 * 60 * 60 * 1000
export const NEW_ADDRESS_LOGIN_URL = `https://${EWIAPP_HOST}/login`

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

function snoozed(): boolean {
  const raw = readStorage(NEW_ADDRESS_DISMISSED_KEY)
  if (raw === null) return false
  const at = Number(raw)
  if (!Number.isFinite(at)) return false
  const age = Date.now() - at
  // A stored time in the future (clock changed) is treated as "dismissed just now" only up to the snooze length.
  return age < NEW_ADDRESS_SNOOZE_MS && age > -NEW_ADDRESS_SNOOZE_MS
}

const COPY: Record<GuardLang, {
  title: string
  body: string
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

export function NewAddressBanner() {
  const lang = useGuardLang()
  const pathname = usePathname()
  const [show, setShow] = useState(false)
  const [standalone, setStandalone] = useState(false)
  // Newest check wins: an older async countPending() must not show a banner a later check hid.
  const runId = useRef(0)
  // "Later" must hold even if the dismissal could not be stored (storage write dropped).
  const dismissedNow = useRef(false)

  const evaluate = useCallback(async () => {
    const id = ++runId.current
    const stale = () => id !== runId.current
    try {
      if (appHostLabel(window.location.hostname) !== 'vercel') { setShow(false); return }
      if (isOffline()) { setShow(false); return }
      if (dismissedNow.current || snoozed() || hasAnyDraft()) { setShow(false); return }
      // Not shown while the check runs; only a clean result shows it.
      const q = await listQueueChecked()
      if (stale()) return
      // An unreadable queue (the helper reports it, it does not throw) hides the banner. Every row
      // except 'noted' still holds a report or photos (pending, sending, failed, or stale-failed).
      const owes = !q.ok || q.rows.some((r) => r.status !== 'noted')
      // Re-read the synchronous gates: a draft may have appeared while IndexedDB answered.
      setStandalone(isStandalone())
      setShow(!owes && !isOffline() && !dismissedNow.current && !snoozed() && !hasAnyDraft())
    } catch {
      if (!stale()) setShow(false)
    }
  }, [])

  useEffect(() => {
    // The cleanup bumps the counter so a check still in flight cannot show the banner after unmount.
    const run = runId
    void evaluate()
    const onVisible = () => { if (document.visibilityState === 'visible') void evaluate() }
    const onChange = () => { void evaluate() }
    const unsubDraft = subscribeDraftChange(onChange)
    const unsubQueue = subscribeQueueChange(onChange)
    window.addEventListener('online', onChange)
    window.addEventListener('offline', onChange)
    window.addEventListener('storage', onChange)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      run.current++
      unsubDraft()
      unsubQueue()
      window.removeEventListener('online', onChange)
      window.removeEventListener('offline', onChange)
      window.removeEventListener('storage', onChange)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [evaluate])

  if (!show || !onSafePath(pathname)) return null
  const t = COPY[lang]

  function dismiss() {
    dismissedNow.current = true
    writeStorage(NEW_ADDRESS_DISMISSED_KEY, String(Date.now()))
    runId.current++
    setShow(false)
  }

  return (
    <div
      role="status"
      className="border-b border-amber-300 bg-amber-50 px-4 py-2 text-xs font-medium text-amber-900"
    >
      <p className="font-semibold">{t.title}</p>
      <p className="mt-0.5">{standalone ? t.standaloneBody : t.body}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {/* A plain link, same tab: the guard decides; nothing here ever navigates by itself. Installed copies
            keep it same-tab too (nothing else in the app opens external links with target=_blank). From an
            installed app that link lands in an in-app view, not the browser, so the standalone steps below
            tell the guard to tap it, choose Open in Chrome / Safari from that screen, and sign in and add
            the home-screen icon from the browser. */}
        <a
          href={NEW_ADDRESS_LOGIN_URL}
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
