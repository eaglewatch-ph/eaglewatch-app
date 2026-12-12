'use client'

import { Fragment } from 'react'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { ClientRollup, OnDutyNoRoundsRow } from '@/lib/post-inspections/rollup'
import type { ComplianceBand } from '@/lib/post-inspections/compliance'

const BAND_CLASS: Record<ComplianceBand, string> = {
  green: 'bg-green-100 text-green-900 border-green-300',
  amber: 'bg-amber-100 text-amber-900 border-amber-300',
  red: 'bg-red-100 text-red-900 border-red-300',
  zero: 'bg-slate-800 text-white border-slate-800',
  na: 'bg-slate-100 text-slate-600 border-slate-300',
}

function PctChip({ pct, band }: { pct: number | null; band: ComplianceBand }) {
  return (
    <span className={`inline-flex min-h-6 items-center rounded-full border px-2 text-xs font-medium ${BAND_CLASS[band]}`}>
      {pct === null ? 'n/a' : `${pct}%`}
    </span>
  )
}

export function RollupClient({
  clients, onDutyNoRounds, enabledSiteCount, periodLabel,
}: {
  clients: ClientRollup[]
  onDutyNoRounds: OnDutyNoRoundsRow[]
  enabledSiteCount: number
  periodLabel: string
}) {
  if (enabledSiteCount === 0) {
    return (
      <div className="rounded-lg border bg-slate-50 px-4 py-6 text-sm text-slate-700">
        No detachment has post inspections enabled yet. Switch a site on from the{' '}
        <Link className={cn('inline-flex items-center md:inline underline', TAP_MD)} href="/dashboard/admin/reports/post-inspections?tab=detachments">
          Detachments tab
        </Link>{' '}
        and it will appear here.
      </div>
    )
  }

  const anyFiling = clients.some((c) => c.filingSiteCount > 0)

  return (
    <div className="space-y-6">
      {!anyFiling && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900" role="status">
          {enabledSiteCount === 1 ? 'The one enabled site has' : `All ${enabledSiteCount} enabled sites have`}{' '}
          not filed a single inspection in {periodLabel}. The percentages below are all zero because nothing has
          been filed yet — not because rounds were failed.
        </div>
      )}

      <section aria-labelledby="rollup-heading">
        <h2 id="rollup-heading" className="mb-2 text-sm font-semibold">Compliance by client — {periodLabel}</h2>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full min-w-[40rem] text-sm">
            <thead className="bg-slate-50 text-left">
              <tr>
                <th className="px-3 py-2 font-medium">Client / site</th>
                <th className="px-3 py-2 font-medium">Compliance</th>
                <th className="px-3 py-2 font-medium">Filed / required</th>
                <th className="px-3 py-2 font-medium">Open findings</th>
                <th className="px-3 py-2 font-medium">Last filed</th>
              </tr>
            </thead>
            <tbody>
              {clients.map((c) => (
                <Fragment key={c.clientId ?? '__unassigned__'}>
                  <tr className="border-t bg-slate-50/60 font-medium">
                    <td className="px-3 py-2">
                      {c.clientName}{' '}
                      <span className="font-normal text-slate-500">
                        ({c.siteCount === 1 ? '1 site' : `${c.siteCount} sites`}
                        {c.filingSiteCount < c.siteCount ? `, ${c.siteCount - c.filingSiteCount} not yet filing` : ''})
                      </span>
                    </td>
                    <td className="px-3 py-2"><PctChip pct={c.pct} band={c.band} /></td>
                    <td className="px-3 py-2 tabular-nums">{c.filed} / {c.required}</td>
                    <td className="px-3 py-2 tabular-nums">{c.openFindings || '—'}</td>
                    <td className="px-3 py-2" />
                  </tr>
                  {c.detachments.map((d) => (
                    <tr key={d.detachmentId} className="border-t">
                      <td className="px-3 py-2 pl-8">
                        <Link
                          className={cn('inline-flex items-center md:inline underline decoration-slate-300 underline-offset-2 hover:decoration-slate-600', TAP_MD)}
                          href={`/dashboard/admin/reports/post-inspections?tab=compliance&det=${d.detachmentId}`}>
                          {d.detachmentName}
                        </Link>
                      </td>
                      <td className="px-3 py-2">
                        {d.everFiled
                          ? <PctChip pct={d.pct} band={d.band} />
                          : <span className="text-xs text-slate-500">Not yet filing</span>}
                      </td>
                      <td className="px-3 py-2 tabular-nums">{d.filed} / {d.required}</td>
                      <td className="px-3 py-2 tabular-nums">{d.openFindings || '—'}</td>
                      <td className="px-3 py-2 text-slate-600">{d.lastFiledDay ?? '—'}</td>
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="crosscheck-heading">
        <h2 id="crosscheck-heading" className="mb-1 text-sm font-semibold">On duty, no rounds filed</h2>
        <p className="mb-2 text-xs text-slate-600">
          Shifts where the DAR shows a supervisor signed on at their supervisory post and no inspection was
          filed. A shift with no DAR is not listed — nobody was on duty to be counted.
        </p>
        {onDutyNoRounds.length === 0 ? (
          <div className="rounded-lg border bg-slate-50 px-4 py-3 text-sm text-slate-600">
            Nothing to show for {periodLabel}.
          </div>
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[40rem] text-sm">
              <thead className="bg-slate-50 text-left">
                <tr>
                  <th className="px-3 py-2 font-medium">Date</th>
                  <th className="px-3 py-2 font-medium">Site</th>
                  <th className="px-3 py-2 font-medium">Area</th>
                  <th className="px-3 py-2 font-medium">Shift</th>
                  <th className="px-3 py-2 font-medium">Supervisor</th>
                  <th className="px-3 py-2 font-medium">Filed</th>
                </tr>
              </thead>
              <tbody>
                {onDutyNoRounds.map((r) => (
                  <tr key={`${r.assignmentId}:${r.shift}:${r.day}`} className="border-t">
                    <td className="px-3 py-2 tabular-nums">{r.day}</td>
                    <td className="px-3 py-2">{r.detachmentName}</td>
                    <td className="px-3 py-2">{r.areaName}</td>
                    <td className="px-3 py-2">{r.shift}</td>
                    <td className="px-3 py-2">{r.supervisorName}</td>
                    <td className="px-3 py-2 tabular-nums">0 of {r.required}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
