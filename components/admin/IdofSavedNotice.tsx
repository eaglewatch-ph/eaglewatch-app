'use client'
// components/admin/IdofSavedNotice.tsx
//
// After a create/update/duplicate/delete on an IDOF entry (Task 8), the admin
// can land on the detachment page, the Posts editor, a duplicated entry's own
// edit page, or a caller-supplied `?next=` — every one of those redirects (and
// IdofRowActions' client-side delete) tags the URL with
// `idofSaved=<detachmentId>`. This widget reads that flag wherever it lands,
// fetches the after-save match summary once, and shows the same "does the
// pool match the IDOF" verdict as IdofMismatchWidget — same wording, same
// three-way link precedence (open proposal > IDOF in force > neither) — so an
// admin who just saved never has to scroll down to the widget to find out
// whether the save actually changed anything.
//
// Mounted once, in app/dashboard/admin/layout.tsx, above every admin page —
// see that file for why it is wrapped in RootWidgetBoundary + <Suspense>.
import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'
import { getIdofMatchSummary, type IdofMatchSummary } from '@/lib/post-proposals/match-summary-action'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { PhtDate } from '@/components/datetime/PhtDate'

// `idofStoreClosed=<YYYY-MM-DD>`: the save redirect adds it when the store was already closed (the nightly auto-close won the race).
// Only a real calendar day is shown.
function validYmd(v: string | null): v is string {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false
  const d = new Date(v + 'T12:00:00Z')
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v
}

export function IdofSavedNotice() {
  const searchParams = useSearchParams()
  const pathname = usePathname()
  const { writeParams } = useUrlParams()
  const detachmentId = searchParams.get('idofSaved')
  const closedParam = searchParams.get('idofStoreClosed')

  // The id the notice is currently showing (or fetching) for. Deliberately
  // NOT the same thing as `detachmentId` above: the param is stripped from
  // the URL right after the fetch starts (see the effect below), so if the
  // render gate used `detachmentId` directly the notice would vanish the
  // instant the strip lands — before the admin ever saw it. `activeId`
  // survives the strip and is cleared only by Dismiss or by navigating away
  // (the second effect below).
  const [activeId, setActiveId] = useState<string | null>(null)
  const [summary, setSummary] = useState<IdofMatchSummary | null>(null)
  const [errored, setErrored] = useState(false)
  const [dismissed, setDismissed] = useState(false)

  // De-dupe guard: prevents a SECOND fetch from starting for an id we've
  // already started one for. This is what makes React 18 StrictMode's
  // double-invoke of this effect fire the action only once (the second
  // invocation sees `dedupeForRef.current === detachmentId` and returns
  // before calling anything).
  //
  // Reset to null whenever `idofSaved` leaves the URL (below) — that's what
  // RE-ARMS the guard for a second save on the same site. Without the reset,
  // a second `?idofSaved=<same id>` redirect would no-op here forever, once
  // per detachment, for the life of the admin layout.
  //
  // 🚨 This ref must NEVER be used to decide whether an in-flight response is
  // stale (that was the bug: the strip below flips `detachmentId` to null on
  // the very next render — in a real browser, Next re-syncs useSearchParams
  // from the shallow history write well before the network response can
  // possibly land — so the effect re-runs, resets this ref to null, and a
  // staleness check of `dedupeForRef.current !== detachmentId` (both against
  // the NOW-cleared ref and the closure's now-stale `detachmentId`) would
  // discard the one real response every single time. `hasPosts: true` never
  // rendered in production because of exactly this). Staleness is `latestSeqRef`
  // below instead — a value that changes ONLY when a genuinely NEW request
  // starts (or the admin navigates away), never merely because the flag that
  // kicked this one off got cleared from the URL.
  const dedupeForRef = useRef<string | null>(null)

  // Monotonic sequence number. Incremented exactly when a NEW fetch starts
  // (captured into `seq` in the closure below) and when the admin navigates
  // away from the page the notice was shown on (the second effect) — i.e.
  // only on events that should invalidate whatever is currently in flight.
  // A `.then`/`.catch` callback applies its response iff its captured `seq`
  // still equals `latestSeqRef.current` — unaffected by the URL strip, which
  // touches neither.
  const latestSeqRef = useRef(0)

  // The pathname the notice belongs to — captured when a fetch starts, and
  // compared against the CURRENT pathname in the second effect so the notice
  // clears when the admin navigates to a different admin page. The layout
  // that mounts this component persists across client navigations, so
  // nothing else would ever unmount (and reset) it.
  const shownPathRef = useRef<string | null>(null)

  // Guards the two `.then`/`.catch` callbacks below against setting state
  // after this component has unmounted.
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    if (!detachmentId) {
      dedupeForRef.current = null
      return
    }
    if (dedupeForRef.current === detachmentId) return
    dedupeForRef.current = detachmentId
    shownPathRef.current = pathname
    setActiveId(detachmentId)
    setDismissed(false)
    setErrored(false)
    setSummary(null)
    const seq = ++latestSeqRef.current
    // The notice lands right after a save's redirect, i.e. on a fresh page
    // load: not before it has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (mountedRef.current && seq === latestSeqRef.current ? getIdofMatchSummary(detachmentId) : null))
      .then((res) => {
        if (!mountedRef.current) return
        if (seq !== latestSeqRef.current) return
        if (!res) return
        if ('ok' in res && res.ok) setSummary(res.data)
        else setErrored(true)
      })
      .catch((err) => {
        console.error('[IdofSavedNotice] failed to load match summary', detachmentId, err)
        if (!mountedRef.current) return
        if (seq === latestSeqRef.current) setErrored(true)
      })
    // The server never reads idofSaved — strip it shallow so a refresh or a
    // shared link doesn't re-show / re-fetch the notice. This is what makes
    // `detachmentId` go back to null above, on the very next render — well
    // before the fetch above can possibly resolve in a real browser. The
    // notice itself stays up because the render gate below reads `activeId`,
    // not `detachmentId`, and the response above is applied by sequence
    // number, not by re-checking `detachmentId`.
    writeParams((sp) => sp.delete('idofSaved'), { shallow: true })
  }, [detachmentId, pathname, writeParams])

  // The closed-store line: independent of the match summary (it must show even when the summary has nothing to say). Like idofSaved the
  // server never reads the param, so it is kept in state and stripped shallow; it is cleared by Dismiss or by moving to another page.
  const [closedOn, setClosedOn] = useState<string | null>(null)
  const closedPathRef = useRef<string | null>(null)
  // De-dupe like dedupeForRef: a re-run with the same param (before the strip lands) must not re-show a dismissed line.
  const closedHandledRef = useRef<string | null>(null)
  useEffect(() => {
    if (closedParam === null) {
      closedHandledRef.current = null
      return
    }
    if (closedHandledRef.current === closedParam) return
    closedHandledRef.current = closedParam
    if (validYmd(closedParam)) {
      setClosedOn(closedParam)
      closedPathRef.current = pathname
    }
    writeParams((sp) => sp.delete('idofStoreClosed'), { shallow: true })
  }, [closedParam, pathname, writeParams])
  useEffect(() => {
    if (closedParam !== null) return
    if (closedPathRef.current !== null && closedPathRef.current !== pathname) {
      closedPathRef.current = null
      setClosedOn(null)
    }
  }, [pathname, closedParam])
  const closedLine = closedOn ? (
    <div
      role="status"
      className="mx-4 mt-3 sm:mx-6 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"
    >
      <span>
        Saved. This store was closed on <PhtDate ymd={closedOn} />. If this line starts a new contract, reactivate the store from its page.
      </span>
      <button
        type="button"
        onClick={() => setClosedOn(null)}
        className={cn(TAP_MD, 'ml-auto inline-flex items-center text-xs underline')}
      >
        Dismiss
      </button>
    </div>
  ) : null

  // Runs on every pathname (or detachmentId) change. Clears the notice once
  // the admin has moved on to a different page than the one it was shown
  // for — but must NOT fire on the navigation that carries the flag itself
  // (the real shape of a redirect(): pathname AND idofSaved both change in
  // ONE render, landing this effect and the fetch effect above in the SAME
  // commit). Guaranteed by the `detachmentId` check below, deliberately NOT
  // by declaration order: `detachmentId` truthy means a request is starting
  // (or already owns) THIS render's pathname — that's the fetch effect's
  // job to own, so this effect steps aside unconditionally, regardless of
  // which of the two effects React happens to run first in the commit.
  // (Verified by a mutation check that swaps the two effects' declaration
  // order — components/admin/__tests__/IdofSavedNotice.test.tsx's "the real
  // redirect-landing order" test stays green either way.)
  useEffect(() => {
    if (detachmentId) return
    if (shownPathRef.current !== null && shownPathRef.current !== pathname) {
      shownPathRef.current = null
      dedupeForRef.current = null
      // Invalidates whatever the fetch effect currently has in flight (for
      // the page we're leaving) so a late response can't clobber the state
      // this navigation just cleared.
      latestSeqRef.current++
      setActiveId(null)
      setSummary(null)
      setErrored(false)
      setDismissed(false)
    }
  }, [pathname, detachmentId])

  // Normally gated on hasPosts (active permanent posts). An all-inactive
  // site with an IDOF in force has none, but IdofMismatchWidget still shows
  // the mismatch card for it (the draft link works — draftToMatchIdof
  // reserves every post's code, active or not) — so this notice shows the
  // same mismatch variant for that case too, rather than going silent. Same
  // precedence rule as everywhere else in this feature (open proposal > IDOF
  // in force > plain text): an open proposal widens this gate on its own too
  // — an all-inactive site with an open proposal but no permanent IDOF in
  // force must still show "Proposal waiting →", not go silent.
  const showable = summary?.hasPosts || (summary?.inactiveOnly && (summary?.idofInForce || summary?.openProposal))
  if (!activeId || dismissed || errored || !summary || !showable) return closedLine

  // Same precedence as IdofMismatchWidget: open proposal > IDOF in force > plain text.
  const nextStep = summary.openProposal ? (
    <Link
      className={cn(TAP_MD, 'inline-flex items-center underline')}
      href={`/dashboard/admin/clients/detachments/${activeId}/posts`}
    >
      Proposal waiting →
    </Link>
  ) : summary.idofInForce ? (
    <Link
      className={cn(TAP_MD, 'inline-flex items-center underline')}
      href={`/dashboard/admin/clients/detachments/${activeId}/posts?match=idof`}
    >
      Draft a proposal to match →
    </Link>
  ) : (
    <span>No permanent IDOF in force over the next 7 days.</span>
  )
  // An all-inactive site is its own variant, independent of `mismatch`: with
  // no permanent IDOF in force every cell is 0 posts vs 0 authorised, so
  // `mismatch` is false even though an open proposal is waiting.
  const inactiveOnly = !summary.hasPosts && summary.inactiveOnly
  const amber = inactiveOnly || summary.mismatch

  return (
    <>
    {closedLine}
    <div
      role="status"
      className={cn(
        'mx-4 mt-3 sm:mx-6 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border p-3 text-sm',
        amber
          ? 'border-amber-300 bg-amber-50 text-amber-900'
          : 'border-emerald-300 bg-emerald-50 text-emerald-900',
      )}
    >
      {inactiveOnly ? (
        <>
          <span className="font-medium">Authorized Manhour saved — all posts at this site are inactive</span>
          {nextStep}
        </>
      ) : summary.mismatch ? (
        <>
          <span className="font-medium">Authorized Manhour saved — posts don&apos;t match it</span>
          <span>Day shift {summary.DS} · Night shift {summary.NS}</span>
          {nextStep}
        </>
      ) : (
        <span className="font-medium">Authorized Manhour saved — posts match it ✓</span>
      )}
      <button
        type="button"
        onClick={() => setDismissed(true)}
        className={cn(TAP_MD, 'ml-auto inline-flex items-center text-xs underline')}
      >
        Dismiss
      </button>
    </div>
    </>
  )
}

export default IdofSavedNotice
