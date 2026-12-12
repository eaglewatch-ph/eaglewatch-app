// app/dashboard/reports/admin/sa-payroll/corrections/page.tsx
//
// SA payroll "Corrections": every sound-off correction in five sections - Requested (SA-filed requests with an effect preview, Approve and
// Reject; plus an admin's stranded requests with Retry / Cancel), Applied (Revert), Rejected, Reverted - and a collapsed "Withdrawn or
// cancelled" list. Admin-only, gated like the other SA-payroll admin pages by gateSaPayrollAdminPage().
//
// Why a page of its own: a Trash correction makes the sound-off's detail page 404 (it filters deleted_at IS NULL), so history and
// Revert cannot live only there. The list is read through the SERVICE-ROLE client AFTER the gate, so Trashed targets stay listed
// and an ordinary (non-super) admin with `reports-admin` edit can revert their own Trash.
//
// Honest states: a failed list read is "couldn't load" (never "No corrections yet"). Buttons come from correctionControlsVisible
// (admin tier + reports-admin edit + not your own record; a failed own-record lookup hides them, see loadCorrectionControls) and cross the RSC boundary as
// plain data. The actions re-check everything.
//
// URL contract (correctionsHref): ?sa= / ?soundoff= filter the list; ?status= shows one section; ?correction= highlights and scrolls to one row.
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { gateSaPayrollAdminPage } from '@/lib/sa-payroll/admin-page-gate'
import { canSeeSectionLink } from '@/lib/admin-rbac/require'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { getRequestNow } from '@/lib/datetime/request-now'
import { loadCorrectionControls } from '@/lib/sa-payroll/corrections/controls'
import { correctionsHref } from '@/lib/sa-payroll/corrections/links'
import { loadCorrectionsList, loadRequestPreviews, type CorrectionStatus, type RequestCard, type RequestPreview } from '@/lib/sa-payroll/corrections/history'
import { loadPendingRequests } from '@/lib/sa-payroll/corrections/pending'
import CorrectionHistory from '@/components/reports/sa-payroll/CorrectionHistory'
import SaPayrollTabs from '../SaPayrollTabs'
import CorrectionRequests from './CorrectionRequests'
import CorrectionsLive from './CorrectionsLive'
import CorrectionsWaiting from './CorrectionsWaiting'
import { UUID_RE } from '@/lib/uuid'

export const metadata = { title: 'SA Payroll Corrections' }

export const dynamic = 'force-dynamic'

type SearchParams = Promise<Record<string, string | string[] | undefined>>

/** A search param that is exactly one uuid; anything else (missing, repeated, malformed) is ignored. */
const uuidParam = (v: string | string[] | undefined): string | undefined => (typeof v === 'string' && UUID_RE.test(v) ? v : undefined)

const STATUS_FILTERS: readonly CorrectionStatus[] = ['requested', 'applied', 'rejected', 'reverted', 'cancelled']
/** A ?status= that is exactly one of the five statuses; anything else is ignored. */
const statusParam = (v: string | string[] | undefined): CorrectionStatus | undefined => STATUS_FILTERS.find((s) => s === v)

function Header({ waitingCount = null }: { waitingCount?: number | null }) {
  return (
    <>
      <SaPayrollTabs active="corrections" counts={{ corrections: waitingCount }} />
      <div>
        <h1 className="text-xl font-bold uppercase tracking-wide text-gray-900">SA Payroll Corrections</h1>
        <p className="mt-0.5 text-xs text-gray-500">
          Every fix made to a Security Assistant&apos;s sound-offs, the requests SAs have sent, and anything still waiting. A correction can be reverted while
          nothing newer touches the same sound-offs and the payroll period is still open.
        </p>
      </div>
    </>
  )
}

export default async function SaPayrollCorrectionsPage({ searchParams }: { searchParams: SearchParams }) {
  const access = await gateSaPayrollAdminPage()
  if (!access) {
    return (
      <div className="p-6">
        <h1 className="text-xl font-bold text-gray-900">SA Payroll Corrections</h1>
        <p className="mt-3 text-sm text-red-600">Not authorised.</p>
      </div>
    )
  }

  if (!hasAdminClient()) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-3')}>
        <Header />
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          Corrections are unavailable right now — try again later.
        </p>
      </div>
    )
  }
  const admin = createAdminClient()

  const sp = await searchParams
  const saId = uuidParam(sp.sa)
  const soundoffId = uuidParam(sp.soundoff)
  const highlightId = uuidParam(sp.correction) ?? null
  const status = statusParam(sp.status)
  const nowMs = getRequestNow()
  const show = (st: CorrectionStatus) => !status || status === st

  // The pending ids are CorrectionsLive's baseline (initialIds) and must be read BEFORE the list, and finish first: a request filed between the two
  // reads then shows up in the rendered cards but not in the baseline, so the first poll reports it as new (one harmless refresh). Read the other
  // way round, the baseline would hold a request the cards lack and polling would never notice the difference. Not derived from the list (it can be
  // ?sa= / ?soundoff= filtered; the baseline is the whole waiting set).
  const pending = await loadPendingRequests(admin)
  const list = await loadCorrectionsList(admin, { saId, soundoffId })
  if (!list.ok) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-3')}>
        <Header />
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          Couldn&apos;t load corrections — reload to retry.
        </p>
      </div>
    )
  }

  // admin tier + reports-admin edit + not your own record, one own-record read for all SAs, fail closed (lib/.../controls.ts); and the effect previews of the SA-filed requests (capped, 3 at a time; skipped
  // when ?status= hides the Requested section, they would only be thrown away). The tab's waiting count comes from the pending read above (strict: a failed
  // read is no badge, never 0).
  const [bySa, previews] = await Promise.all([
    loadCorrectionControls(access, list.items.map((i) => i.saId)),
    show('requested') ? loadRequestPreviews(admin, list.items, nowMs) : Promise.resolve({} as Record<string, RequestPreview>),
  ])
  const controls: Record<string, boolean> = Object.fromEntries(list.items.map((i) => [i.id, bySa[i.saId] === true]))
  const waitingCount = pending.ok ? pending.items.length : null

  const by = (st: CorrectionStatus) => list.items.filter((i) => i.status === st)
  const requested = by('requested')
  // SA-filed requests are decided with Approve / Reject; an admin's stranded ones (and any whose filer is unknown) keep Retry / Cancel
  const cards: RequestCard[] = requested.filter((i) => i.requestedByOwnLogin).map((i) => ({ item: i, preview: previews[i.id] ?? { ok: 'pending' }, controls: controls[i.id] === true }))
  const stranded = requested.filter((i) => !i.requestedByOwnLogin)
  const soundoffLinks = canSeeSectionLink(access, 'reports-sa')
  const filtered = !!(saId || soundoffId)
  const saLabel = list.items.find((i) => i.saName)?.saName
  // who filed a request could not be read (the whole batch lookup, or one SA's employee row): those requests fall back to the admin-started
  // list below with no controls, so the reviewer is told rather than left to think an SA's request was started by an admin
  const filerUnknown = requested.some((i) => i.ownLoginUnknown)
  const history = (st: CorrectionStatus) => (
    <CorrectionHistory items={by(st)} controls={controls} highlightId={highlightId} showSa soundoffLinks={soundoffLinks} emptyText="None" />
  )

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
      <Header waitingCount={waitingCount} />

      {(filtered || status) && (
        <p className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
          <span>
            Showing {soundoffId ? 'corrections for one sound-off' : 'corrections'}
            {saId && saLabel ? <> for <strong>{saLabel}</strong></> : null}
            {status ? <> in <strong>{status === 'cancelled' ? 'withdrawn or cancelled' : status}</strong></> : null}.
          </span>
          <Link href={correctionsHref()} className={cn('inline-flex items-center text-blue-700 underline', TAP_MD)}>Show all</Link>
        </p>
      )}

      <CorrectionsLive initialIds={pending.ok ? pending.items.map((i) => i.id) : null}>
        {show('requested') && (
          <section aria-labelledby="requested-heading" className="space-y-2">
            <h2 id="requested-heading" className="text-sm font-semibold uppercase tracking-wide text-gray-700">Requested</h2>
            {filerUnknown && (
              <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                Couldn&apos;t tell who filed some requests — reload to retry. Until then they are listed as started by an admin, without Retry or Cancel.
              </p>
            )}
            {cards.length === 0 && stranded.length === 0 && (
              <p className="rounded-lg border border-gray-200 bg-white px-4 py-4 text-center text-sm text-gray-500">None</p>
            )}
            {cards.length > 0 && <CorrectionRequests cards={cards} highlightId={highlightId} soundoffLinks={soundoffLinks} />}
            {stranded.length > 0 && (
              <>
                <h3 className="pt-1 text-xs font-medium text-gray-600">Started by an admin and not finished</h3>
                <CorrectionsWaiting items={stranded} controls={controls} nowMs={nowMs} highlightId={highlightId} soundoffLinks={soundoffLinks} />
              </>
            )}
          </section>
        )}

        {show('applied') && (
          <section aria-labelledby="applied-heading" className="space-y-2">
            <h2 id="applied-heading" className="text-sm font-semibold uppercase tracking-wide text-gray-700">Applied</h2>
            {history('applied')}
          </section>
        )}

        {show('rejected') && (
          <section aria-labelledby="rejected-heading" className="space-y-2">
            <h2 id="rejected-heading" className="text-sm font-semibold uppercase tracking-wide text-gray-700">Rejected</h2>
            {history('rejected')}
          </section>
        )}

        {show('reverted') && (
          <section aria-labelledby="reverted-heading" className="space-y-2">
            <h2 id="reverted-heading" className="text-sm font-semibold uppercase tracking-wide text-gray-700">Reverted</h2>
            {history('reverted')}
          </section>
        )}

        {show('cancelled') && by('cancelled').length > 0 && (
          <details className="rounded-lg border border-gray-200 bg-white px-3 py-2" open={status === 'cancelled' || by('cancelled').some((i) => i.id === highlightId)}>
            <summary className={cn('cursor-pointer text-sm font-medium text-gray-700', TAP_MD)}>Withdrawn or cancelled ({by('cancelled').length})</summary>
            <div className="pt-2">{history('cancelled')}</div>
          </details>
        )}
      </CorrectionsLive>
    </div>
  )
}
