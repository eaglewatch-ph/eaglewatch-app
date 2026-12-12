// app/dashboard/admin/deployment/expiring-files/overview/DueByMonthSection.tsx
// Client component — "Renewals due by month": a leading Overdue cell + 12
// forward month cells, each linking into the All records tab (?month=); the License count links to the Licences tab. The
// document chips (the same ones the history / by-detachment tables use) switch
// which document types are counted, DEFAULT CLINIC (APE + Chest PA) — the panel
// exists for the medical officer's clinic-batch planning (Chest PA's 6-month
// cycle); the other chips make it useful to everyone else.
//
// The toggle used to be a pair of `?cal=` Link chips, i.e. a full navigation
// that re-ran every Overview loader — for a change that needs NO new data at
// all (`data` already carries every type's counts; the view only decides
// which ones to sum). It is now local state, so it flips instantly; `?cal=`
// is still written to the URL with history.replaceState so shared links open
// on the same view. The month cells stay real links — those DO change tab.
'use client'

import Link from 'next/link'
import { useState } from 'react'
import { DOC201_GRID_SHORT_LABELS, DOC201_LESC_KEY, type Doc201GridKey } from '@/lib/doc201/expiry'
import { DocFilterChips } from '@/components/doc201/DocFilterChips'
import { packHref } from '@/lib/doc201/chase-downloads'
import { filterViewSelection } from '@/lib/doc201/doc-filter-views'
import {
  linkedKeys, monthLicenceHref, monthRecordsHref, monthTypeRecordsHref, overdueLicenceHref, overdueRecordsHref, restOfMonthLabel,
} from './due-by-month-links'
import {
  dueByMonthClinicActions, dueByMonthDescription, dueByMonthKeys, dueByMonthParam, type DueByMonthView,
} from './due-by-month-view'
import type { DueByMonthData, DueByMonthBucket } from '@/lib/doc201/due-by-month'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import SectionCard from './SectionCard'
import NoDateLicenceLink from './NoDateLicenceLink'

/** "Oct 2026" from "2026-10" — noon-UTC anchored date-only (lint:tz idiom). */
function monthLabel(month: string): string {
  return new Date(`${month}-01T12:00:00Z`).toLocaleDateString('en-PH', {
    month: 'short', year: 'numeric', timeZone: 'UTC',
  })
}

function visibleTotal(bucket: DueByMonthBucket, keys: readonly Doc201GridKey[]): number {
  return keys.reduce((n, k) => n + (bucket.perType[k] ?? 0), 0)
}

export default function DueByMonthSection({
  data,
  initialView,
  typeIdByKey,
  today,
  noDateCount = null,
}: {
  data: DueByMonthData | null
  initialView: DueByMonthView
  typeIdByKey: Partial<Record<Doc201GridKey, string>>
  /** PHT today from the server (never read here): the current month's link starts at it. */
  today: string
  /** Active guards with no licence date (they are on no calendar cell); null = unknown / not allowed to see it: no link. */
  noDateCount?: number | null
}) {
  const [view, setView] = useState<DueByMonthView>(initialView)

  // `clinic` is the default, so it clears the param instead of writing cal=clinic.
  // replaceState (not router.push) — the data is already on the client.
  function selectView(v: DueByMonthView) {
    setView(v)
    const params = new URLSearchParams(window.location.search)
    const written = dueByMonthParam(v)
    if (written) params.set('cal', written)
    else params.delete('cal')
    const qs = params.toString()
    window.history.replaceState(null, '', qs ? `${window.location.pathname}?${qs}` : window.location.pathname)
  }

  const keys: readonly Doc201GridKey[] = dueByMonthKeys(view)
  const clinicActions = dueByMonthClinicActions(view)
  // The totals' records links cover the record documents only (see due-by-month-links.ts); the licence opens the Licences tab: as its own
  // "Licence: N" line when other documents are shown, and as the total's own link in the License-only view (nothing else to link).
  const linked = linkedKeys(view)
  const licenceOnly = linked.length === 0
  const overdueHref = overdueRecordsHref(linked) ?? overdueLicenceHref()
  const overdueLinkedTotal = visibleTotal(data?.overdue ?? { total: 0, perType: {} }, linked)

  return (
    <SectionCard
      title="Renewals due by month"
      // Starts folded (the summary line and chips stay in the header); the calendar anchor `#due-by-month` opens it. A failed read is never folded.
      collapsible={!!data}
      openOnHash={['due-by-month']}
      bodyId="due-by-month-body"
      description={<p>{dueByMonthDescription(view)}</p>}
      actions={
        <>
          <DocFilterChips view={view} onSelect={selectView} ariaLabel="Filter the calendar by document" />
          <NoDateLicenceLink count={noDateCount} />
          {clinicActions && (
            <a
              href="/dashboard/admin/deployment/expiring-files/clinic-ics"
              className={cn(TAP_MD, 'inline-flex items-center rounded-full border bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground hover:bg-accent')}
            >
              Add to calendar (.ics)
            </a>
          )}
        </>
      }
    >

      {!data ? (
        <p className="mt-3 rounded-md border bg-muted px-3 py-4 text-sm text-muted-foreground">
          Couldn&apos;t load the renewal calendar.
        </p>
      ) : (
        // ONE tree, responsive classes only: a vertical list of full-width rows on a phone (a 130px-wide cell row scrolled sideways at 390px),
        // the horizontal scrolling row from `sm` up. Below `sm` each cell's label / count / chips are a wrapping flex row; from `sm` they stack.
        <div className="mt-3 flex flex-col gap-2 pb-1 sm:flex-row sm:overflow-x-auto">
          {/* Overdue backlog — the expired slice (before today) for the linked documents, with no renewal in review */}
          <div className="rounded-md border border-danger-bg bg-danger-bg px-3 py-2 sm:min-w-[130px] sm:shrink-0">
            <Link
              href={overdueHref}
              title={licenceOnly ? 'Opens the Licences list: every guard whose licence has expired' : undefined}
              className={cn(TAP_MD, 'flex flex-wrap items-baseline gap-x-2 hover:underline sm:block')}
            >
              <span className="block text-xs font-medium text-danger-fg">Overdue</span>
              <span className="ml-auto block text-lg font-bold text-danger-fg sm:ml-0">{visibleTotal(data.overdue, keys)}</span>
              {!licenceOnly && overdueLinkedTotal !== visibleTotal(data.overdue, keys) && (
                <span className="block text-xs text-danger-fg">opens {overdueLinkedTotal} (documents only)</span>
              )}
            </Link>
            <span className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 sm:block sm:space-y-0.5">
              {keys.map((k) => {
                const n = data.overdue.perType[k] ?? 0
                if (n === 0) return null
                // The licence line opens the Licences tab, except in the License-only view where the total above already does.
                if (k === DOC201_LESC_KEY && !licenceOnly) {
                  return (
                    <Link
                      key={k}
                      href={overdueLicenceHref()}
                      aria-label={`Licence: ${n} guard${n === 1 ? '' : 's'} with an expired licence, open the Licences list`}
                      className={cn(TAP_MD, 'block text-xs text-danger-fg hover:underline')}
                    >
                      Licence: {n} →
                    </Link>
                  )
                }
                return (
                  <span key={k} className="block text-xs text-danger-fg">
                    {DOC201_GRID_SHORT_LABELS[k]} {n}
                  </span>
                )
              })}
            </span>
            {visibleTotal(data.overdue, keys) > 0 && (
              <a
                href={packHref('pdf', { selection: filterViewSelection(view) })}
                className={cn(TAP_MD, 'mt-1 block text-xs font-medium text-danger-fg hover:underline')}
              >
                Print chase pack
              </a>
            )}
          </div>

          {data.months.map((m) => {
            const total = visibleTotal(m, keys)
            const linkedTotal = visibleTotal(m, linked)
            const monthHref = monthRecordsHref(m.month, today, linked) ?? monthLicenceHref(m.month, today)
            const rest = restOfMonthLabel(m.month, today, monthLabel(m.month).split(' ')[0])
            const heading = (
              <>
                <span className="block text-xs font-medium text-muted-foreground">{monthLabel(m.month)}</span>
                {rest && <span className="block text-xs text-muted-foreground">{rest}</span>}
                <span className={`ml-auto block text-lg font-bold sm:ml-0 ${total === 0 ? 'text-muted-foreground' : 'text-foreground'}`}>
                  {total === 0 ? '—' : total}
                </span>
                {!licenceOnly && linkedTotal !== total && (
                  <span className="block text-xs text-muted-foreground">opens {linkedTotal} (documents only)</span>
                )}
              </>
            )
            return (
              <div
                key={m.month}
                className="rounded-md border bg-card px-3 py-2 sm:min-w-[130px] sm:shrink-0"
              >
                <Link
                  href={monthHref}
                  title={licenceOnly ? `Opens the Licences list for ${monthLabel(m.month)}` : undefined}
                  className={cn(TAP_MD, 'flex flex-wrap items-baseline gap-x-2 hover:underline sm:block')}
                >
                  {heading}
                </Link>
                <span className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 sm:block sm:space-y-0.5">
                  {keys.map((k) => {
                    const n = m.perType[k] ?? 0
                    if (n === 0) return null
                    if (k === DOC201_LESC_KEY) {
                      // In the License-only view the total above already opens the licence list: a plain line, no second link to the same place.
                      if (licenceOnly) return <span key={k} className="block text-xs text-muted-foreground">{DOC201_GRID_SHORT_LABELS[k]} {n}</span>
                      return (
                        <Link
                          key={k}
                          href={monthLicenceHref(m.month, today)}
                          aria-label={`Licence: ${n} guard${n === 1 ? '' : 's'} due in ${monthLabel(m.month)}, open the Licences list`}
                          title="Security licence expiry (from the employee record): opens the Licences list"
                          className={cn(TAP_MD, 'block text-xs text-muted-foreground hover:text-link hover:underline')}
                        >
                          Licence: {n} →
                        </Link>
                      )
                    }
                    const typeId = typeIdByKey[k]
                    // No type id (the type row is missing): a plain line, never a link that would list a different set.
                    if (!typeId) {
                      return <span key={k} className="block text-xs text-muted-foreground">{DOC201_GRID_SHORT_LABELS[k]} {n}</span>
                    }
                    return (
                      <Link key={k} href={monthTypeRecordsHref(m.month, today, typeId)} className={cn(TAP_MD, 'block text-xs text-muted-foreground hover:text-link hover:underline')}>
                        {DOC201_GRID_SHORT_LABELS[k]} {n}
                      </Link>
                    )
                  })}
                </span>
                {clinicActions && total > 0 ? (
                  <a
                    href={`/dashboard/admin/deployment/expiring-files/clinic-batch/pdf?month=${m.month}&types=${keys.join(',')}`}
                    className={cn(TAP_MD, 'mt-1 block text-xs font-medium text-link hover:underline')}
                  >
                    Print clinic batch
                  </a>
                ) : null}
              </div>
            )
          })}
        </div>
      )}
    </SectionCard>
  )
}
