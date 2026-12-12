'use client'

// components/offline/OfflineGuideReader.tsx
// The saved Guard Guide, read with no signal (#2428). Served for the guide's own URLs by the service worker's navigation fallback
// (an empty precached shell at /offline/guide: it carries no guide text and no contact directory, only the renderers; the content
// comes from the phone's own IndexedDB copy) and reached from the offline hub.
//
// What it renders comes only from the stored record, admitted by useSavedGuide (rule A0: the session cookie names the record's
// owner, the session is not a lost one, the copy is under 30 days). The blocks are the same GuideBlocks the online pages use,
// with the record's own contact directory, profile and viewer, so a link or a number never depends on the bundle's env.
//
// Back online: on mount (and on each `online` event) it asks the server through refreshGuide. A definitive answer proves
// connectivity (`navigator.onLine` is not trusted); only a copy the server just applied or renewed (an authorised check) shows
// "Open the live guide" and, on a real guide URL, goes once to the live page of the topic being read (location.replace: the live
// pages ignore the hash, so a plain reload would land on a different topic). That hand-over is guarded by a device-wide marker in
// safe-storage (no `history.state`): it goes only when the marker was written and reads back, and the previous one is older than
// 5 minutes. Unverifiable storage -> only the button. A denial or a 401 shows neither.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import SiteDataBlockedBanner from '@/components/SiteDataBlockedBanner'
import { PhtDate } from '@/components/datetime/PhtDate'
import { GuideBlocks } from '@/components/guard-guide/GuideBlocks'
import { GuideIndex } from '@/components/guard-guide/GuideIndex'
import { GuideIcon } from '@/components/guard-guide/icons'
import { guideTitle } from '@/lib/guard-guide/audience'
import { GUARD_GUIDE_PATH, isGuideNavigationPath } from '@/lib/guard-guide/paths'
import { sectionSearchText, templateTitles } from '@/lib/guard-guide/search'
import { parseGuideTarget, refreshGuide, type GuideRecord, type GuideTarget } from '@/lib/offline/guide-store'
import { formatSavedAgo } from '@/lib/offline/relative-time'
import { useSavedGuide } from '@/lib/offline/use-saved-guide'
import { isOnline } from '@/lib/offline/use-online-status'
import { readStorage, writeStorage } from '@/lib/safe-storage'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export const LIVE_TRY_KEY = 'ew-guide-live-try'
export const LIVE_TRY_GAP_MS = 5 * 60 * 1000

/** The live page of what the reader shows: the topic list, or that topic's own page. */
function liveGuideHref(target: GuideTarget): string {
  return target.kind === 'home' ? GUARD_GUIDE_PATH : `${GUARD_GUIDE_PATH}/${encodeURIComponent(target.id)}`
}

/** Go once to the live page of the current topic, only when the marker can be written, read back, and is not recent. */
function handOverToLivePage(): void {
  if (!isGuideNavigationPath(window.location.pathname)) return
  const previous = Number(readStorage(LIVE_TRY_KEY))
  const at = Date.now()
  if (Number.isFinite(previous) && previous > 0 && at - previous < LIVE_TRY_GAP_MS) return
  const stamp = String(at)
  if (!writeStorage(LIVE_TRY_KEY, stamp) || readStorage(LIVE_TRY_KEY) !== stamp) return
  window.location.replace(liveGuideHref(parseGuideTarget(window.location.pathname, window.location.hash)))
}

const link = `inline-flex items-center text-sm font-medium text-link hover:underline ${TAP_ALWAYS}`

function NotFound() {
  return (
    <div className="space-y-3">
      <p className="text-base text-muted-foreground">This topic isn&apos;t in your saved guide.</p>
      <a href="#topics" className={link}>
        ← All topics
      </a>
    </div>
  )
}

function Home({ record }: { record: GuideRecord }) {
  // Search text is built here from the saved copy (its own directory, the same viewer the topics render with): the bundle
  // carries no contact directory, and a link the viewer cannot see adds no text.
  const items = useMemo(() => {
    const viewer = { roles: record.viewer.roles, previewGuard: false, supervisorPosition: record.viewer.supervisorPosition }
    // One unreadable directory entry must not cost every topic its body text: only well-formed entries reach the search text.
    const directory = record.directory.filter(
      (c) => typeof c === 'object' && c !== null && typeof c.id === 'string' && typeof c.name === 'string',
    )
    return record.sections.map((s) => {
      const base = { id: s.id, title: s.title, summary: s.summary, audience: s.audience, icon: s.icon }
      // One malformed block or directory entry in the saved copy must not take the whole list down: that section keeps
      // its card and is searchable by title and summary only.
      try {
        return {
          ...base,
          templates: templateTitles(s).filter((t) => typeof t === 'string'), // a saved title that is not text never reaches a card
          text: sectionSearchText(s, viewer, directory),
        }
      } catch {
        return { ...base, templates: [], text: `${s.title}\n${s.summary}` }
      }
    })
  }, [record])
  return (
    <div id="topics">
      <GuideIndex items={items} query="" topicHref={(id) => `#${id}`} />
    </div>
  )
}

function Section({ record, id }: { record: GuideRecord; id: string }) {
  const section = record.sections.find((s) => s.id === id)
  if (!section) return <NotFound /> // a bogus id and a section this viewer may not read are the same answer
  return (
    <article className="space-y-5">
      <a href="#topics" className={link}>
        ← All topics
      </a>
      <div className="flex items-center gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-blue-700">
          <GuideIcon name={section.icon} className="h-5 w-5" />
        </span>
        <div className="min-w-0">
          <h2 className="text-2xl font-bold text-foreground">{section.title}</h2>
          <p className="text-base text-muted-foreground">{section.summary}</p>
        </div>
      </div>
      <GuideBlocks
        sectionId={section.id}
        blocks={section.blocks}
        profile={record.profile}
        viewer={{ roles: record.viewer.roles, previewGuard: false, supervisorPosition: record.viewer.supervisorPosition }}
        viewerId={record.userId}
        guideVersion={record.guideVersion}
        topicIds={record.sections.map((s) => s.id)}
        topicHref={(topicId) => `#${topicId}`}
        directory={record.directory}
      />
    </article>
  )
}

export default function OfflineGuideReader() {
  const { saved, now, reload } = useSavedGuide()
  const [target, setTarget] = useState<GuideTarget | null>(null) // parsed in an effect: the URL is not known on the server
  const [proven, setProven] = useState(false)
  const shown = useRef<string | null>(null)

  useEffect(() => {
    const read = () => {
      const next = parseGuideTarget(window.location.pathname, window.location.hash)
      setTarget(next)
      // A topic tap targets an id no element carries, so the browser does not scroll: start the new topic at its top.
      const key = next.kind === 'home' ? '' : next.id
      if (shown.current !== null && shown.current !== key) window.scrollTo(0, 0)
      shown.current = key
    }
    read()
    window.addEventListener('hashchange', read)
    window.addEventListener('popstate', read)
    return () => {
      window.removeEventListener('hashchange', read)
      window.removeEventListener('popstate', read)
    }
  }, [])

  const check = useCallback(async () => {
    const { result, answered } = await refreshGuide()
    if (!answered) return
    reload()
    // Only an authorised check (the server applied or renewed the copy) offers the live guide: a denial or a 401 must not.
    const authorised = result === 'applied' || result === 'renewed'
    setProven(authorised)
    if (authorised) handOverToLivePage()
  }, [reload])

  useEffect(() => {
    if (isOnline()) void check()
    const onOnline = () => void check()
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [check])

  return (
    <div className="min-h-dvh bg-muted text-foreground">
      <SiteDataBlockedBanner variant="inline" />
      {saved.state !== 'loading' && (
        <div className="mx-auto w-full max-w-3xl space-y-5 px-4 py-6 pb-24">
          {saved.state === 'none' && (
            <p className="text-base text-muted-foreground">
              The guide isn&apos;t saved on this phone yet. Open the app with signal once and it saves itself.
            </p>
          )}
          {saved.state === 'too-old' && (
            <p className="text-base text-muted-foreground">This saved guide is too old to show. Connect once to refresh it.</p>
          )}
          {saved.state === 'valid' && target && (
            <>
              <div className="space-y-1">
                <h1 className="text-2xl font-bold text-foreground">{guideTitle(saved.record.audience)}</h1>
                <p className="text-xs text-muted-foreground">
                  Offline copy · updated <PhtDate ymd={saved.record.guideVersion} /> · saved{' '}
                  {formatSavedAgo(saved.record.savedAt, now)}
                </p>
              </div>
              {target.kind === 'home' ? <Home record={saved.record} /> : <Section record={saved.record} id={target.id} />}
            </>
          )}
          {proven && saved.state === 'valid' && (
            <a
              href={liveGuideHref(target ?? { kind: 'home' })}
              className={`inline-flex items-center rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground ${TAP_ALWAYS}`}
            >
              Open the live guide
            </a>
          )}
        </div>
      )}
    </div>
  )
}
