'use client'

// components/reports/dmc/CellComplianceSection.tsx
//
// The "Store & compliance" section of a clicked McDonald's DTR cell: the store's duty hours and authorised manhours for the date, the
// guard's violations on it and their UIRs. Loaded lazily by loadDtrCellCompliance when the card / modal opens. Opt-in: only mounted
// when the page passes `dtrCompliance` to DtrPivotTable (McDonald's DTR page), so the Planet Sports and supervisors-portal grids are
// unchanged. A failed load shows fixed retry copy, never the action's error text (hard rule h34).
import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { loadDtrCellCompliance, type DtrCellComplianceInput } from '@/lib/dmc/cell-compliance-action'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { fmtHrsLabel } from '@/lib/dmc/shift-times-label'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { DtrCellCompliance, DtrCellDutyShift } from '@/lib/dmc/cell-types'

const LOAD_FAILED = 'Loading the store and compliance details failed — check your connection and try again.'

type State =
  | { phase: 'loading' }
  | { phase: 'error' }
  | { phase: 'ready'; data: DtrCellCompliance }

const humanize = (s: string) => s.replace(/_/g, ' ')

function DutyRow({ label, shift, own }: { label: 'DS' | 'NS'; shift: DtrCellDutyShift; own: boolean }) {
  return (
    <li className={`flex flex-wrap items-baseline gap-x-2 rounded px-2 py-1 ${own ? 'bg-blue-50 ring-1 ring-blue-200 font-medium text-blue-900' : 'text-gray-700'}`}>
      <span className="w-7 shrink-0">{label}</span>
      <span>{shift.range}</span>
      <span className="text-gray-500">{fmtHrsLabel(shift.hours)}h</span>
      {own && <span className="text-[11px] uppercase tracking-wide text-blue-700">guard&apos;s shift</span>}
    </li>
  )
}

export default function CellComplianceSection({ surface, detachmentId, guardId, date }: DtrCellComplianceInput) {
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<State>({ phase: 'loading' })

  useEffect(() => {
    let cancelled = false
    setState({ phase: 'loading' })
    ;(async () => {
      try {
        const res = await loadDtrCellCompliance({ surface, detachmentId, guardId, date })
        if (cancelled) return
        setState('error' in res ? { phase: 'error' } : { phase: 'ready', data: res.data })
      } catch (e) {
        if (cancelled || isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'dmc:load-cell-compliance')
        setState({ phase: 'error' })
      }
    })()
    return () => { cancelled = true }
  }, [surface, detachmentId, guardId, date, attempt])

  const reload = useCallback(() => setAttempt((n) => n + 1), [])

  return (
    <section aria-label="Store and compliance" data-testid="cell-compliance" className="px-6 py-4 border-t border-gray-100 space-y-3 text-sm">
      <h3 className="text-sm font-semibold text-gray-900">Store &amp; compliance</h3>
      {state.phase === 'loading' && (
        <p role="status" aria-busy="true" className="text-gray-500">Loading store and compliance details…</p>
      )}
      {state.phase === 'error' && (
        <div role="alert" className="space-y-2">
          <p className="text-red-700">{LOAD_FAILED}</p>
          <button
            type="button"
            onClick={reload}
            className={`${TAP_MD} text-sm px-3 py-1.5 rounded-lg border border-gray-300 bg-white hover:bg-gray-100 text-gray-700`}
          >
            Retry
          </button>
        </div>
      )}
      {state.phase === 'ready' && <Ready data={state.data} />}
    </section>
  )
}

function Ready({ data }: { data: DtrCellCompliance }) {
  const { duty, ownShift, violations, uir } = data
  return (
    <>
      <div>
        <h4 className="text-xs font-medium uppercase tracking-wide text-gray-500 mb-1">Store duty hours</h4>
        {duty.ds || duty.ns ? (
          <ul className="space-y-0.5">
            {duty.ds && <DutyRow label="DS" shift={duty.ds} own={ownShift === 'DS'} />}
            {duty.ns && <DutyRow label="NS" shift={duty.ns} own={ownShift === 'NS'} />}
          </ul>
        ) : (
          <p className="text-gray-500">No authorised post on this date.</p>
        )}
      </div>

      <div>
        <h4 className="text-xs font-medium uppercase tracking-wide text-gray-500 mb-1">Authorised manhours</h4>
        <p className="text-gray-800">{duty.manhoursText ?? 'None authorised on this date.'}</p>
      </div>

      <div>
        <h4 className="text-xs font-medium uppercase tracking-wide text-gray-500 mb-1">Violations</h4>
        {violations.length === 0 ? (
          <p className="text-gray-500">No violations on this date.</p>
        ) : (
          <ul className="space-y-1">
            {violations.map((v) => (
              <li key={v.kind} className="text-amber-900">
                <span aria-hidden>⚠ </span>{v.text}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <h4 className="text-xs font-medium uppercase tracking-wide text-gray-500 mb-1">UIR</h4>
        {uir.state === 'not_required' ? (
          <p className="text-gray-500">UIRs not required for this store on this date.</p>
        ) : (
          <>
            {uir.state === 'lacking' && (
              <p className="text-amber-900"><span aria-hidden>⚠ </span>UIR lacking: {uir.filed} of 2 filed</p>
            )}
            {uir.state === 'ok' && <p className="text-gray-800">{uir.filed} of 2 UIRs filed.</p>}
            {uir.state === 'none_owed' && <p className="text-gray-500">No UIR owed: no counted duty day for this guard on this date.</p>}
          </>
        )}
        {uir.uirs.length > 0 && (
          <ul className="mt-1 space-y-0.5">
            {uir.uirs.map((u) => (
              <li key={u.id}>
                <Link
                  href={`/dashboard/reports/securityassistant/uir/${u.id}`}
                  className={`${TAP_MD} inline-flex items-center text-blue-600 hover:text-blue-800 hover:underline`}
                >
                  {u.ref ?? 'UIR'}
                </Link>
                <span className="ml-2 text-gray-500 capitalize">{humanize(u.status)}</span>
              </li>
            ))}
          </ul>
        )}
        {uir.uirs.length === 0 && uir.state !== 'not_required' && <p className="text-gray-500">No UIRs filed for this duty date.</p>}
      </div>
    </>
  )
}
