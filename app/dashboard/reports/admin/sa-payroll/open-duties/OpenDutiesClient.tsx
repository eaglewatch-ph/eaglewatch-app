'use client'

// app/dashboard/reports/admin/sa-payroll/open-duties/OpenDutiesClient.tsx
//
// The Open duties table. CLIENT BOUNDARY: runtime imports are limited to ./open-duty-shared (formatAge, labels,
// window options), UI/lib helpers and the server actions; every other open-duty import is `import type`
// (client-boundary.test.ts + `npm run build` guard it). Receives plain data only.
//
// Fix: the row menu only REPORTS which row was picked; this component owns the ONE SoundoffFixDialog and mounts it at the end of
// the fragment, outside the table (a fixed overlay inside a <tr>, a transformed element or the overflow-clipped table wrapper
// would break). Which SAs may be fixed is decided on the server (`controlsVisible`, plain booleans).

import { useCallback, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { BellRing } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { useUrlParams } from '@/lib/use-url-params'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { fmtDate } from '@/lib/movements/format'
import { formatAge, partnerHintText, OPEN_DUTY_KIND_LABEL, OPEN_DUTY_WINDOWS, DEFAULT_OPEN_DUTY_WINDOW, type OpenDutyKind } from '@/lib/sa-payroll/open-duty-shared'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { focusFirstAvailable } from '@/lib/ui/focus-fallback'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { classifyNudgeResult, NUDGE_STOPS_LOOP, summarizeBulkNudge, type NudgeOutcome } from '@/lib/sa-payroll/nudge-outcome'
import type { OpenDutyViewRow } from './open-duty-view'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import SoundoffFixDialog, { type FixApplied, type FixTarget } from '@/components/reports/sa-payroll/SoundoffFixDialog'
import { dayMonthPht } from '@/lib/datetime/day-month-pht'
import { correctionsHref } from '@/lib/sa-payroll/corrections/links'
import { waitingRequestHref } from '@/lib/sa-payroll/corrections/waiting-links'
import { exportOpenDutyRows } from '../export-actions'
import { nudgeSaAllOwed } from '../queue-actions'
import { OPEN_DUTY_CSV_COLUMNS, type OpenDutyCsvRow } from './open-duties-csv'
import OpenDutyRowActions, { NO_SA_ACCESS_TITLE } from './OpenDutyRowActions'

/** "Fix requested 2 Oct": the PHT day the SA asked, day first like the SA's own waiting line; just "Fix requested" when the instant is unreadable. */
const fixRequestedText = (requestedAt: string) => { const day = dayMonthPht(requestedAt); return day ? `Fix requested ${day}` : 'Fix requested' }

const BASE = '/dashboard/reports/admin/sa-payroll/open-duties'

type OnDutyNowRow = { saId: string; saName: string; soundoffId: string; at: string; periodCode: string }

type Props = {
  rows: OpenDutyViewRow[]
  saOptions: { id: string; name: string }[]
  periodsForFilter: { id: string; code: string; start: string; end: string }[]
  /** The RESOLVED filter: periodId is the canonical id, window the effective (possibly widened) size. */
  filter: { saId: string | null; periodId: string | null; kind: OpenDutyKind | null; window: 6 | 12 | 24 }
  notice: 'unknown_period' | null
  scanUnavailable: boolean
  onDutyNow: OnDutyNowRow[]
  nowMs: number
  canNudge: boolean
  canOpenSaPages: boolean
  remindableSaIds: string[]
  /** saId -> may this viewer fix that SA's sound-offs (correctionControlsVisible, computed on the server; absent = no). */
  controlsVisible: Record<string, boolean>
  /** soundoffId -> the waiting SA correction request for it (plain data). Empty when none, or when the read failed (see pendingUnknown). */
  pendingBySoundoff: Record<string, { id: string; requestedAt: string }>
  /** the waiting-requests read failed: one banner; Fix stays enabled (the server refuses a duplicate with alreadyWaiting anyway) */
  pendingUnknown: boolean
  /** Replayed by the CSV export (ListExportMenu → exportOpenDutyRows). */
  exportParams: Record<string, string>
  exportFilename: string
}

export default function OpenDutiesClient(props: Props) {
  const { rows, filter } = props
  const router = useRouter()
  const { writeParams } = useUrlParams()
  // NON-shallow on purpose: page.tsx reads every one of these params (lint:shallow-params).
  const setParam = useCallback(
    (key: string, value: string | null) => {
      writeParams((sp) => {
        if (value) sp.set(key, value)
        else sp.delete(key)
      })
    },
    [writeParams],
  )
  // Bulk reminder: one nudgeSaAllOwed per SA, one at a time (rate-limited 30/h server-side). Only SAs with a duty a reminder
  // can reach are included; the rest are counted in the dialog so nobody wonders why they were skipped.
  const remindable = new Set(props.remindableSaIds)
  const saOnScreen = [...new Map(rows.map((r) => [r.saId, r.saName])).entries()].map(([id, name]) => ({ id, name }))
  const targets = saOnScreen.filter((s) => remindable.has(s.id))
  const unreachable = saOnScreen.length - targets.length
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [done, setDone] = useState<number | null>(null)       // null = idle; else how many SAs are finished
  const bulkRunning = useRef(false)                           // a ref, not state: two clicks in one tick must not start two loops

  async function remindAll() {
    if (bulkRunning.current) return
    bulkRunning.current = true
    setDone(0)
    const tally: Partial<Record<NudgeOutcome, number>> = {}
    let stoppedBy: NudgeOutcome | null = null
    let attempted = 0
    try {
      for (const sa of targets) {
        let outcome: NudgeOutcome
        try {
          outcome = classifyNudgeResult(await nudgeSaAllOwed(sa.id))
        } catch {
          // Server actions REJECT (e.g. a deploy invalidated this tab's action ids): count it, never show the raw error.
          addBreadcrumbLazy('action.rejected', 'sa-payroll:bulk-remind')
          outcome = 'failed'
        }
        attempted++
        tally[outcome] = (tally[outcome] ?? 0) + 1
        setDone(attempted)
        if (NUDGE_STOPS_LOOP.has(outcome)) { stoppedBy = outcome; break }       // applies to every remaining SA too
      }
    } finally {
      bulkRunning.current = false
      setDone(null)
      setConfirmOpen(false)
    }
    const summary = summarizeBulkNudge(tally, stoppedBy, targets.length - attempted + (stoppedBy ? 1 : 0))
    if (tally.failed || stoppedBy) toast.error(summary, { duration: 8000 })
    else toast.success(summary)
  }
  // The ONE Fix dialog. `opener` is the row menu's trigger, so closing the dialog can return focus to it.
  const [fix, setFix] = useState<FixTarget | null>(null)
  const fixOpener = useRef<{ opener: HTMLElement | null; fallback: HTMLElement | null } | null>(null)
  function openFix(r: OpenDutyViewRow, opener: HTMLElement | null) {
    // A successful fix revalidates the row away, so the opener is usually gone by the time the dialog closes: remember the
    // table wrapper too (StatusInlineSelect pattern) and land focus there rather than on <body>.
    fixOpener.current = { opener, fallback: (opener?.closest('[data-open-duties-focus-fallback]') as HTMLElement | null) ?? null }
    // Rows here are never on-duty-now (the scan moves that Start to the separate panel), so the flag is false by construction;
    // the server action re-derives it from the canonical rows anyway.
    setFix({ soundoffId: r.soundoffId, saName: r.saName, kind: r.kind, at: r.at, onDutyNow: false })
  }
  const closeFix = useCallback(() => {
    setFix(null)
    const restore = fixOpener.current
    fixOpener.current = null
    if (!restore) return
    // rAF: runs after React has applied the revalidated list (the fixed row unmounted)
    requestAnimationFrame(() => { focusFirstAvailable([restore.opener, restore.fallback]) })
  }, [])
  function fixApplied(r: FixApplied) {
    // A Trash fix removes the sound-off's own page (it 404s); send the admin to the Corrections page, where it can be reverted.
    // Every other kind stays: the action already revalidated, so this table re-renders without the fixed row (no router.refresh()).
    if (r.kind === 'trash') router.push(correctionsHref({ sa: r.saId, soundoff: r.soundoffId }))
  }
  const filtersActive = !!(filter.saId || filter.periodId || filter.kind)
  const periodCount = new Set(rows.flatMap((r) => r.periods.map((p) => p.periodStart))).size

  return (
    <>
      {props.notice === 'unknown_period' && (
        <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900">
          That period link isn&apos;t recognised — showing all periods
        </p>
      )}

      {/* Filter bar */}
      <div className="flex flex-wrap items-end gap-3">
        <FilterSelect label="Security Assistant" aria="Filter by Security Assistant" value={filter.saId ?? ''} onChange={(v) => setParam('sa', v || null)}>
          <option value="">All SAs</option>
          {props.saOptions.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </FilterSelect>
        <FilterSelect label="Period" aria="Filter by payroll period" value={filter.periodId ?? ''} onChange={(v) => setParam('period', v || null)}>
          <option value="">All periods</option>
          {props.periodsForFilter.map((p) => <option key={p.id} value={p.id}>{p.code} · {fmtDate(p.start)} → {fmtDate(p.end)}</option>)}
        </FilterSelect>
        <FilterSelect label="Kind" aria="Filter by kind of open duty" value={filter.kind ?? ''} onChange={(v) => setParam('kind', v || null)}>
          <option value="">All kinds</option>
          {(Object.keys(OPEN_DUTY_KIND_LABEL) as OpenDutyKind[]).map((k) => <option key={k} value={k}>{OPEN_DUTY_KIND_LABEL[k]}</option>)}
        </FilterSelect>
        <FilterSelect label="Window" aria="How many finished payroll periods to scan" value={String(filter.window)} onChange={(v) => setParam('window', v === String(DEFAULT_OPEN_DUTY_WINDOW) ? null : v)}>
          {OPEN_DUTY_WINDOWS.map((n) => <option key={n} value={n}>Last {n} periods</option>)}
        </FilterSelect>
        {(filtersActive || props.notice) && (
          <Link href={BASE} className={cn('inline-flex items-center text-sm text-blue-700 underline', TAP_MD)}>Clear filters</Link>
        )}
        {/* Fetched on click by the admin-gated action; it runs the SAME view as this page, so the file is exactly the rows above.
            An unreadable scan makes the action reject (a generic alert) — a download never ships an empty or partial file. */}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {props.canNudge && !props.scanUnavailable && rows.length > 0 && (
            <button
              type="button"
              onClick={() => setConfirmOpen(true)}
              disabled={targets.length === 0 || done !== null}
              title={targets.length === 0 ? "No SA on screen has an open duty a reminder can reach (current period, or older than 12 periods)" : undefined}
              className={cn('inline-flex items-center gap-1.5 rounded border border-blue-200 bg-blue-50 px-3 text-sm font-medium text-blue-800 hover:bg-blue-100 disabled:opacity-50', TAP_MD)}
            >
              <BellRing className="h-4 w-4" aria-hidden="true" />
              Remind SAs with open duties ({targets.length})
            </button>
          )}
          <ListExportMenu<OpenDutyCsvRow>
            label="Open duties"
            csv={{ filename: props.exportFilename, columns: OPEN_DUTY_CSV_COLUMNS, fetchRows: () => exportOpenDutyRows(props.exportParams) }}
          />
        </div>
      </div>

      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`Remind ${targets.length} ${targets.length === 1 ? 'SA' : 'SAs'} with open duties?`}
        description={
          <span className="block space-y-2 text-left">
            <span className="block">
              Each SA gets one reminder listing every finished period they still owe, with the ones blocked by open sound-offs flagged. SAs already reminded today are skipped.
            </span>
            <span role="list" className="block max-h-48 overflow-y-auto">
              {targets.map((t) => <span key={t.id} role="listitem" className="block">{t.name}</span>)}
            </span>
            {unreachable > 0 && (
              <span className="block font-medium">
                {unreachable} more {unreachable === 1 ? 'SA has' : 'SAs have'} open duties a reminder can&apos;t reach (current period, or older than 12 periods) — they are not included.
              </span>
            )}
          </span>
        }
        confirmLabel={`Send ${targets.length} ${targets.length === 1 ? 'reminder' : 'reminders'}`}
        pendingLabel={`Reminding ${Math.min((done ?? 0) + 1, targets.length)} of ${targets.length}…`}
        pending={done !== null}
        onConfirm={remindAll}
      />

      {props.pendingUnknown && (
        <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          Couldn&apos;t check waiting correction requests — a row may already have a fix waiting that isn&apos;t marked here.
        </p>
      )}
      {props.scanUnavailable ? (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          Couldn&apos;t read sound-offs right now — the open-duty count is unknown, not zero. Try again in a moment.
        </p>
      ) : (
        <p className="text-sm text-gray-700" data-testid="open-duty-summary">
          {rows.length} open sound-off{rows.length === 1 ? '' : 's'} across {periodCount} period{periodCount === 1 ? '' : 's'}
        </p>
      )}

      {props.onDutyNow.length > 0 && (
        <section role="status" aria-label="On duty now" className="rounded-lg bg-sky-50 px-4 py-3 text-sm text-sky-800">
          <p className="font-medium">On duty now</p>
          <p className="text-xs">Not a problem — still on shift</p>
          <ul className="mt-1 space-y-0.5">
            {props.onDutyNow.map((o) => (
              <li key={o.soundoffId}>
                {o.saName} · started <PhtDateTime value={o.at} preset="medium" /> · {formatAge(props.nowMs - Date.parse(o.at))} ago · {o.periodCode}
              </li>
            ))}
          </ul>
        </section>
      )}

      {!props.scanUnavailable && rows.length === 0 && (
        <p className="rounded-lg border border-gray-200 bg-white px-4 py-8 text-center text-sm text-gray-500">
          {filtersActive ? (
            <>
              No open duties for this SA and period.{' '}
              <Link href={BASE} className={cn('inline-flex items-center text-blue-700 underline', TAP_MD)}>Clear filters</Link>
            </>
          ) : (
            'No open duties — every owed period is free of open sound-offs.'
          )}
        </p>
      )}

      {!props.scanUnavailable && rows.length > 0 && (
        <div data-open-duties-focus-fallback="" tabIndex={-1} className="relative overflow-x-auto rounded-xl border border-gray-200 bg-white outline-none">
          <table className="w-full border-separate border-spacing-0 text-sm">
            <thead>
              <tr>
                {['Security Assistant', 'Period', 'Kind', 'Time', 'Age', 'Hint'].map((h) => (
                  <th key={h} scope="col" className="border-b border-gray-200 bg-gray-50 px-3 py-2 text-left text-xs font-semibold uppercase tracking-wider text-gray-600">{h}</th>
                ))}
                <th scope="col" className="border-b border-gray-200 bg-gray-50 px-3 py-2"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.soundoffId} className="odd:bg-white even:bg-gray-50/40">
                  <td className="border-b border-gray-100 px-3 py-2 font-medium text-gray-900">{r.saName}</td>
                  <td className="border-b border-gray-100 px-3 py-2 text-gray-700">
                    {r.periods.map((p) => (
                      <span key={p.periodId} className="mr-2 whitespace-nowrap" title={`${fmtDate(p.periodStart)} → ${fmtDate(p.periodEnd)}`}>{p.periodCode}</span>
                    ))}
                  </td>
                  <td className="border-b border-gray-100 px-3 py-2 text-gray-700">
                    {OPEN_DUTY_KIND_LABEL[r.kind]}
                    {props.pendingBySoundoff[r.soundoffId] && (
                      <Link
                        href={waitingRequestHref(props.pendingBySoundoff[r.soundoffId].id)}
                        title="A Security Assistant asked for this to be fixed — open the Corrections tab to decide it"
                        className={cn('mt-0.5 flex w-fit items-center whitespace-nowrap rounded bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-800 hover:underline', TAP_MD)}
                      >
                        {fixRequestedText(props.pendingBySoundoff[r.soundoffId].requestedAt)}
                      </Link>
                    )}
                  </td>
                  <td className="border-b border-gray-100 px-3 py-2 whitespace-nowrap text-gray-700">
                    {props.canOpenSaPages ? (
                      <Link href={`/dashboard/reports/securityassistant/soundoff/${r.soundoffId}`} className={cn('inline-flex items-center text-blue-700 underline', TAP_MD)}>
                        <PhtDateTime value={r.at} preset="medium" />
                      </Link>
                    ) : (
                      <span title={NO_SA_ACCESS_TITLE}><PhtDateTime value={r.at} preset="medium" /></span>
                    )}
                  </td>
                  <td className="border-b border-gray-100 px-3 py-2 whitespace-nowrap text-gray-700">{formatAge(props.nowMs - Date.parse(r.at))}</td>
                  <td className="border-b border-gray-100 px-3 py-2 text-xs text-gray-500">{partnerHintText(r)}</td>
                  <td className="border-b border-gray-100 px-3 py-2 text-right">
                    <OpenDutyRowActions
                      saId={r.saId}
                      saName={r.saName}
                      soundoffId={r.soundoffId}
                      kind={r.kind}
                      periodId={r.periods[0].periodId}
                      dmcId={r.periods.find((p) => p.dmcId)?.dmcId ?? null}
                      canOpenSaPages={props.canOpenSaPages}
                      canNudge={props.canNudge}
                      reminderCovered={r.reminderCovered}
                      reminderGap={r.reminderGap}
                      canFix={props.controlsVisible[r.saId] === true}
                      pendingCorrectionId={props.pendingBySoundoff[r.soundoffId]?.id ?? null}
                      onFix={(opener) => openFix(r, opener)}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {fix && (
        <SoundoffFixDialog
          key={fix.soundoffId}
          target={fix}
          nowMs={props.nowMs}
          wording="admin"
          onClose={closeFix}
          onApplied={fixApplied}
        />
      )}
    </>
  )
}

function FilterSelect({ label, aria, value, onChange, children }: {
  label: string; aria: string; value: string; onChange: (v: string) => void; children: React.ReactNode
}) {
  return (
    <div className="min-w-[150px]">
      <span className="mb-1 block text-xs text-gray-500">{label}</span>
      <select
        aria-label={aria}
        value={value}
        onChange={(e) => onChange(e.currentTarget.value)}
        className={cn('w-full rounded border border-gray-300 px-2 text-sm', TAP_SELECT_MD)}
      >
        {children}
      </select>
    </div>
  )
}
