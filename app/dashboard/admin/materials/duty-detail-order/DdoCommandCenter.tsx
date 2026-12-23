'use client'

import { useCallback, useState, useTransition } from 'react'
import { useRouter, usePathname, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { toast } from 'sonner'
import {
  AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle,
  AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction,
} from '@/components/ui/alert-dialog'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { formatTimestampDatePHT } from '@/lib/datetime/pht'
import { PhtDate } from '@/components/datetime/PhtDate'
import type { DdoDashboardRow, DdoDashboardFilter, DdoStatus } from '@/lib/ddo/dashboard'
import { generateDdosBulk, dismissDdoRegen, emailDdo, emailDdosBulk, setDetachmentDdoEmailPause } from './actions'

export type RunRow = {
  id: string
  actorName: string | null
  runType: string
  scopeLabel: string
  generatedCount: number
  skippedCount: number
  failedCount: number
  ddoIds: string[]
  createdAt: string
}

type Props = {
  rows: DdoDashboardRow[]
  counts: { current: number; due: number; overdue: number; total: number }
  total: number
  page: number
  perPage: number
  filter: DdoDashboardFilter
  clients: string[]
  areas: string[]
  canEdit: boolean
  missingCount: number
  emailableCount: number
  emailPaused: boolean
  runs: RunRow[]
  today: string
  dueDay: number
}

const PRINT_BASE = '/dashboard/admin/materials/duty-detail-order/print'
const EXPORT_PATH = '/dashboard/admin/materials/duty-detail-order/export'
const PDF_BASE = '/dashboard/admin/materials/duty-detail-order/pdf'

const STATUS_STYLE: Record<DdoStatus, string> = {
  current: 'bg-emerald-100 text-emerald-800 ring-emerald-600/20',
  due: 'bg-amber-100 text-amber-800 ring-amber-600/20',
  overdue: 'bg-rose-100 text-rose-800 ring-rose-600/20',
}
const STATUS_LABEL: Record<DdoStatus, string> = { current: 'Current', due: 'Due', overdue: 'Overdue' }

function StatusPill({ status }: { status: DdoStatus }) {
  return (
    <span className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset', STATUS_STYLE[status])}>
      {STATUS_LABEL[status]}
    </span>
  )
}

export default function DdoCommandCenter(props: Props) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const pathname = usePathname()
  const sp = useSearchParams()
  const { writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()
  const [busy, setBusy] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [confirm, setConfirm] = useState<
    | null
    | { mode: 'all_missing' | 'selected'; count: number }
    | { mode: 'email_all' | 'email_selected'; count: number }
    | { mode: 'email_one'; count: number; ddoId: string }
  >(null)
  const [showRuns, setShowRuns] = useState(false)

  const setParam = useCallback((updates: Record<string, string | null>) => {
    startTransition(() => writeParams((next) => {
      for (const [k, v] of Object.entries(updates)) {
        if (v === null || v === '') next.delete(k)
        else next.set(k, v)
      }
      // any filter change resets to page 1
      if (!('page' in updates)) next.delete('page')
    }))
  }, [writeParams])

  const toggle = (id: string) =>
    setSelected((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const togglePage = () =>
    setSelected((prev) => {
      const ids = props.rows.map((r) => r.detachmentId)
      const allOn = ids.every((id) => prev.has(id))
      const n = new Set(prev)
      ids.forEach((id) => (allOn ? n.delete(id) : n.add(id)))
      return n
    })

  async function runBulk(mode: 'all_missing' | 'selected', detachmentIds?: string[]) {
    setBusy(true)
    try {
      const res = mode === 'all_missing'
        ? await generateDdosBulk({ mode: 'all_missing' })
        : await generateDdosBulk({ mode: 'selected', detachmentIds: detachmentIds ?? [] })
      // Every action here revalidates the dashboard on success (the action response carries the fresh page), so the ok paths add no refresh of their own;
      // a returned error (or the paused no-op) revalidated nothing, so it refreshes only when an earlier rejected call owes the recovery refresh.
      const refreshOwed = noteServerReached()
      if (!res.ok) { toast.error(res.error); if (refreshOwed) await safeRefresh(); return }
      const { generated, skippedEmpty, failed, ids } = res.data
      const parts = [`Generated ${generated} DDO${generated === 1 ? '' : 's'}`]
      if (skippedEmpty > 0) parts.push(`${skippedEmpty} empty-roster shell${skippedEmpty === 1 ? '' : 's'}`)
      if (failed.length > 0) parts.push(`${failed.length} failed`)
      const message = parts.join(' · ')
      if (ids.length > 0) {
        toast.success(message, {
          duration: 12000,
          action: { label: 'Print all', onClick: () => window.open(`${PRINT_BASE}?ids=${ids.join(',')}`, '_blank') },
        })
      } else {
        toast.message(message)
      }
      if (failed.length > 0) {
        toast.error(`Failed: ${failed.slice(0, 3).map((f) => f.name).join(', ')}${failed.length > 3 ? '…' : ''}`)
      }
      setSelected(new Set())
    } finally {
      setBusy(false)
      setConfirm(null)
    }
  }

  async function runEmail(scope:
    | { kind: 'one'; ddoId: string }
    | { kind: 'all' }
    | { kind: 'selected'; detachmentIds: string[] },
  ) {
    setBusy(true)
    try {
      const res =
        scope.kind === 'one' ? await emailDdo(scope.ddoId)
        : scope.kind === 'all' ? await emailDdosBulk({ mode: 'all_current' })
        : await emailDdosBulk({ mode: 'selected', detachmentIds: scope.detachmentIds })
      const refreshOwed = noteServerReached() // see runBulk: the ok send revalidated; an error or the paused no-op did not
      if (!res.ok) { toast.error(res.error); if (refreshOwed) await safeRefresh(); return }
      if (res.data.paused) {
        toast.message('DDO emailing is paused — re-enable it in Settings → Duty Detail Order.', { duration: 9000 })
        if (refreshOwed) await safeRefresh()
        return
      }
      const { sent, noRecipient, disabled, failed, configured, pausedCount, pausedByClient, pausedBySite } = res.data
      const breakdown = [
        pausedByClient > 0 ? `${pausedByClient} client` : null,
        pausedBySite > 0 ? `${pausedBySite} site` : null,
      ].filter(Boolean).join(' / ')
      const pausedSuffix = pausedCount > 0
        ? ` · ${pausedCount} paused${breakdown ? ` (${breakdown})` : ''}`
        : ''
      if (!configured) {
        const parts = [`${disabled} would be emailed`]
        if (noRecipient > 0) parts.push(`${noRecipient} no address`)
        toast.message(`Email is off in this environment — ${parts.join(' · ')}${pausedSuffix}`, { duration: 9000 })
      } else {
        const parts = [`Emailed ${sent} DDO${sent === 1 ? '' : 's'}`]
        if (noRecipient > 0) parts.push(`${noRecipient} no address`)
        if (failed.length > 0) parts.push(`${failed.length} failed`)
        const msg = parts.join(' · ') + pausedSuffix
        if (failed.length > 0) toast.error(msg)
        else toast.success(msg)
      }
      setSelected(new Set())
    } finally {
      setBusy(false)
      setConfirm(null)
    }
  }

  async function dismissRegen(detachmentId: string) {
    setBusy(true)
    try {
      const res = await dismissDdoRegen(detachmentId)
      const refreshOwed = noteServerReached() // see runBulk: the ok dismissal revalidated; an error did not
      if ('error' in res) { toast.error(res.error); if (refreshOwed) await safeRefresh(); return }
      toast.success('Regeneration request dismissed.')
    } finally {
      setBusy(false)
    }
  }

  async function setSitePause(detachmentId: string, state: 'inherit' | 'pause' | 'send') {
    setBusy(true)
    try {
      const res = await setDetachmentDdoEmailPause(detachmentId, state)
      const refreshOwed = noteServerReached() // see runBulk: the ok change revalidated; an error did not
      if (!res.ok) { toast.error(res.error); if (refreshOwed) await safeRefresh(); return }
      toast.success('Email pause updated.')
    } finally {
      setBusy(false)
    }
  }

  const totalPages = Math.max(1, Math.ceil(props.total / props.perPage))
  const mkPageHref = (p: number) => {
    const next = new URLSearchParams(sp?.toString() ?? '')
    next.set('page', String(p))
    return `${pathname}?${next.toString()}`
  }

  const allPageSelected = props.rows.length > 0 && props.rows.every((r) => selected.has(r.detachmentId))
  const selectedCount = selected.size

  const filed = props.counts.current
  const emailPaused = props.emailPaused
  const inputCls = 'rounded-md border border-gray-300 px-2 py-1 text-base md:text-sm'
  // Trap 1's corollary: never fold TAP_MD into a class string shared with a
  // native <select> — split so the select gets TAP_SELECT_MD (h-11) instead.
  const selectCls = cn(inputCls, TAP_SELECT_MD)
  const fieldCls = cn(inputCls, TAP_MD)

  return (
    <div className="px-4 py-6 space-y-4 max-w-[1400px] mx-auto">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-gray-900">Duty Detail Order — Command Center</h1>
          <p className="text-xs text-gray-500">
            Grace cutoff: day {props.dueDay} of the month. Sites missing this month&rsquo;s DDO show as Due on/before that day, Overdue after.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => setShowRuns((v) => !v)} className={cn(TAP_MD, 'rounded-md border border-gray-300 px-2.5 py-1 text-sm hover:bg-gray-50')}>
            Recent runs ({props.runs.length})
          </button>
          {props.filter.client && (
            <a
              href={`${PDF_BASE}?client=${encodeURIComponent(props.filter.client)}`}
              target="_blank"
              rel="noreferrer"
              className={cn(TAP_MD, 'inline-flex items-center rounded-md border border-gray-300 px-2.5 py-1 text-sm hover:bg-gray-50')}
              title={`Download every current DDO for ${props.filter.client} as one PDF`}
            >
              Bundle PDF
            </a>
          )}
          <ExportCsvButton exportPath={EXPORT_PATH} />
        </div>
      </div>

      {/* Summary strip */}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-2.5 py-1 text-emerald-800">{props.counts.current} Current</span>
        <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-2.5 py-1 text-amber-800">{props.counts.due} Due</span>
        <span className="inline-flex items-center gap-1 rounded-md bg-rose-50 px-2.5 py-1 text-rose-800">{props.counts.overdue} Overdue</span>
        <span className="text-gray-500">— {filed} of {props.counts.total} filed this month</span>
      </div>

      {/* Bulk + filters bar */}
      <div className="flex flex-wrap items-center gap-2">
        {props.canEdit && (
          <button
            onClick={() => setConfirm({ mode: 'all_missing', count: props.missingCount })}
            disabled={busy || props.missingCount === 0}
            className={cn(TAP_MD, 'rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50')}
          >
            Generate all missing ({props.missingCount})
          </button>
        )}
        {props.canEdit && selectedCount > 0 && (
          <button
            onClick={() => setConfirm({ mode: 'selected', count: selectedCount })}
            disabled={busy}
            className={cn(TAP_MD, 'rounded-md border border-blue-600 px-3 py-1.5 text-sm font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50')}
          >
            Generate selected ({selectedCount})
          </button>
        )}
        {props.canEdit && (
          <button
            onClick={() => setConfirm({ mode: 'email_all', count: props.emailableCount })}
            disabled={busy || props.emailableCount === 0}
            className={cn(TAP_MD, 'inline-flex items-center rounded-md border border-emerald-600 px-3 py-1.5 text-sm font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-50')}
            title={emailPaused ? 'DDO emailing is paused in Settings' : "Email each active site's current DDO PDF to its detachment email"}
          >
            Email all current ({props.emailableCount})
            {emailPaused && <span className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-amber-500" title="DDO emailing is paused in Settings" />}
          </button>
        )}
        {props.canEdit && selectedCount > 0 && (
          <button
            onClick={() => setConfirm({ mode: 'email_selected', count: selectedCount })}
            disabled={busy}
            className={cn(TAP_MD, 'rounded-md border border-emerald-600 px-3 py-1.5 text-sm font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-50')}
          >
            Email selected ({selectedCount})
          </button>
        )}
        <div className="flex flex-wrap items-center gap-2 ml-auto">
          <select value={props.filter.status ?? 'all'} onChange={(e) => setParam({ status: e.target.value === 'all' ? null : e.target.value })} className={selectCls}>
            <option value="all">All statuses</option>
            <option value="overdue">Overdue</option>
            <option value="due">Due</option>
            <option value="current">Current</option>
          </select>
          <select value={props.filter.client ?? ''} onChange={(e) => setParam({ client: e.target.value || null })} className={selectCls}>
            <option value="">All clients</option>
            {props.clients.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <select value={props.filter.area ?? ''} onChange={(e) => setParam({ area: e.target.value || null })} className={selectCls}>
            <option value="">All areas</option>
            {props.areas.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
          <select
            value={props.filter.emailPaused === true ? 'paused' : props.filter.emailPaused === false ? 'active' : 'all'}
            onChange={(e) => setParam({ email: e.target.value === 'all' ? null : e.target.value })}
            className={selectCls}
          >
            <option value="all">Email: all</option>
            <option value="paused">Email: paused</option>
            <option value="active">Email: active</option>
          </select>
          <select
            value={props.filter.autoEmail === true ? 'on' : props.filter.autoEmail === false ? 'off' : 'all'}
            onChange={(e) => setParam({ autoemail: e.target.value === 'all' ? null : e.target.value })}
            className={selectCls}
          >
            <option value="all">Auto-email: all</option>
            <option value="on">Auto-email: on</option>
            <option value="off">Auto-email: off</option>
          </select>
          <input
            defaultValue={props.filter.q ?? ''}
            onKeyDown={(e) => { if (e.key === 'Enter') setParam({ q: (e.target as HTMLInputElement).value || null }) }}
            placeholder="Search detachment / client…"
            className={cn(fieldCls, 'w-56')}
          />
        </div>
      </div>

      {showRuns && (
        <div className="rounded-md border border-gray-200 bg-gray-50 p-3 text-sm">
          <div className="mb-2 font-medium text-gray-700">Recent bulk runs</div>
          {props.runs.length === 0 ? (
            <div className="text-gray-500">No runs yet.</div>
          ) : (
            <table className="w-full text-xs">
              <thead className="text-gray-500">
                <tr className="text-left">
                  <th className="py-1 pr-3">When</th><th className="py-1 pr-3">By</th><th className="py-1 pr-3">Scope</th>
                  <th className="py-1 pr-3">Generated</th><th className="py-1 pr-3">Empty</th><th className="py-1 pr-3">Failed</th><th className="py-1">Output</th>
                </tr>
              </thead>
              <tbody>
                {props.runs.map((r) => (
                  <tr key={r.id} className="border-t border-gray-200">
                    <td className="py-1 pr-3 whitespace-nowrap"><PhtDate instant={r.createdAt} /></td>
                    <td className="py-1 pr-3">{r.actorName ?? '—'}</td>
                    <td className="py-1 pr-3">{r.scopeLabel}</td>
                    <td className="py-1 pr-3">{r.generatedCount}</td>
                    <td className="py-1 pr-3">{r.skippedCount}</td>
                    <td className="py-1 pr-3">{r.failedCount}</td>
                    <td className="py-1">
                      {r.ddoIds.length > 0 ? (
                        <span className="flex items-center gap-2">
                          <a className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:underline')} href={`${PRINT_BASE}?ids=${r.ddoIds.join(',')}`} target="_blank" rel="noreferrer">Print all</a>
                          <a className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:underline')} href={`${PDF_BASE}?ids=${r.ddoIds.join(',')}`} target="_blank" rel="noreferrer">PDF all</a>
                        </span>
                      ) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* Table */}
      <div className={cn('overflow-x-auto rounded-md border border-gray-200', isPending && 'opacity-60')}>
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-left text-xs text-gray-500">
            <tr>
              {props.canEdit && (
                <th className="w-10 px-3 py-2">
                  <label className={cn(TAP_MD, 'flex items-center justify-center')}>
                    {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_MD and forwards the tap */}
                    <input type="checkbox" checked={allPageSelected} onChange={togglePage} aria-label="Select page" />
                  </label>
                </th>
              )}
              <th className="px-3 py-2">Detachment</th>
              <th className="px-3 py-2">Last DDO</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2">Current No.</th>
              <th className="px-3 py-2">Last emailed</th>
              <th className="px-3 py-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {props.rows.length === 0 && (
              <tr><td colSpan={props.canEdit ? 7 : 6} className="px-3 py-8 text-center text-gray-400">No detachments match these filters.</td></tr>
            )}
            {props.rows.map((r) => (
              <tr key={r.detachmentId} className="border-t border-gray-100 hover:bg-gray-50">
                {props.canEdit && (
                  <td className="px-3 py-2">
                    <label className={cn(TAP_MD, 'flex items-center justify-center')}>
                      {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_MD and forwards the tap */}
                      <input type="checkbox" checked={selected.has(r.detachmentId)} onChange={() => toggle(r.detachmentId)} aria-label={`Select ${r.name}`} />
                    </label>
                  </td>
                )}
                <td className="px-3 py-2">
                  <div className="font-medium text-gray-900">{r.name}</div>
                  <div className="text-xs text-gray-500">{r.client || '—'}{r.area ? ` · ${r.area}` : ''}</div>
                </td>
                <td className="px-3 py-2">
                  {r.lastDdo
                    ? <div><div>{r.lastDdo.periodLabel}</div><div className="text-xs text-gray-500">Issued {r.lastDdo.issuedDate}</div></div>
                    : <span className="text-gray-400">Never</span>}
                </td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-1.5">
                    <StatusPill status={r.status} />
                    {r.regenRequested && (
                      <span className="inline-flex items-center gap-1">
                        <span
                          title="A supervisor flagged a roster change and requested a fresh DDO"
                          className="inline-flex items-center rounded-full bg-violet-100 px-2 py-0.5 text-xs font-medium text-violet-800 ring-1 ring-inset ring-violet-600/20"
                        >
                          Regen requested
                        </span>
                        {props.canEdit && (
                          <button
                            onClick={() => dismissRegen(r.detachmentId)}
                            disabled={busy}
                            className={cn(TAP_MD, 'text-xs text-gray-400 hover:text-gray-600 hover:underline disabled:opacity-50')}
                          >
                            Dismiss
                          </button>
                        )}
                      </span>
                    )}
                    {r.emailPaused && (
                      <span
                        title="DDO emails are paused for this site (by the site or its client)"
                        className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 ring-1 ring-inset ring-amber-600/20"
                      >
                        Email paused
                      </span>
                    )}
                    <span
                      title="Auto-email cadence (resolved client + site override)"
                      className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${
                        r.autoEmailEnabled
                          ? 'bg-emerald-100 text-emerald-800 ring-emerald-600/20'
                          : 'bg-gray-100 text-gray-600 ring-gray-500/20'
                      }`}
                    >
                      Auto-email: {r.autoEmailEnabled ? `Day ${r.emailDay}` : 'Off'}
                    </span>
                    {props.canEdit && (
                      <select
                        aria-label={`DDO email pause for ${r.name}`}
                        value={r.detachmentPaused === true ? 'pause' : r.detachmentPaused === false ? 'send' : 'inherit'}
                        disabled={busy}
                        onChange={(e) => setSitePause(r.detachmentId, e.target.value as 'inherit' | 'pause' | 'send')}
                        className={cn(TAP_SELECT_MD, 'rounded border border-gray-200 px-1 py-0.5 text-base md:text-[11px] text-gray-600 disabled:opacity-50')}
                        title="Inherit client · Pause this site · Force-send"
                      >
                        <option value="inherit">Email: inherit</option>
                        <option value="pause">Email: pause</option>
                        <option value="send">Email: force-send</option>
                      </select>
                    )}
                  </div>
                </td>
                <td className="px-3 py-2 text-xs text-gray-600">{r.currentDdoNo ?? '—'}</td>
                <td className="px-3 py-2 text-xs">
                  {r.lastEmailedAt ? (
                    r.lastEmailStatus === 'failed' ? (
                      <span
                        className="inline-flex items-center gap-1 font-medium text-rose-700"
                        title={`Last DDO email failed on ${formatTimestampDatePHT(r.lastEmailedAt)} — resend to try again`}
                      >
                        ✉ Failed
                      </span>
                    ) : (
                      <span className="text-gray-600" title={`Emailed to ${(r.lastEmailedTo ?? []).join(', ')}`}>
                        <PhtDate instant={r.lastEmailedAt} />
                      </span>
                    )
                  ) : (
                    <span className="text-gray-300">—</span>
                  )}
                </td>
                <td className="px-3 py-2">
                  <div className="flex items-center justify-end gap-2 text-xs">
                    {props.canEdit && (
                      <button onClick={() => runBulk('selected', [r.detachmentId])} disabled={busy} className={cn(TAP_MD, 'rounded border border-blue-600 px-2 py-0.5 text-blue-700 hover:bg-blue-50 disabled:opacity-50')}>
                        Generate
                      </button>
                    )}
                    <Link href={`/dashboard/admin/clients/detachments/${r.detachmentId}/ddo`} className={cn(TAP_MD, 'inline-flex items-center text-gray-600 hover:underline')}>History</Link>
                    {r.currentDdoId ? (
                      <>
                        <a href={`${PRINT_BASE}?ids=${r.currentDdoId}`} target="_blank" rel="noreferrer" className={cn(TAP_MD, 'inline-flex items-center text-gray-600 hover:underline')}>Print</a>
                        <a href={`${PDF_BASE}?ids=${r.currentDdoId}`} target="_blank" rel="noreferrer" className={cn(TAP_MD, 'inline-flex items-center text-gray-600 hover:underline')}>PDF</a>
                      </>
                    ) : (
                      <>
                        <span className="text-gray-300">Print</span>
                        <span className="text-gray-300">PDF</span>
                      </>
                    )}
                    {props.canEdit && r.currentDdoId && (
                      <button
                        onClick={() => setConfirm({ mode: 'email_one', count: 1, ddoId: r.currentDdoId as string })}
                        disabled={busy || r.emailPaused}
                        className={cn(TAP_MD, 'inline-flex items-center text-emerald-700 hover:underline disabled:opacity-50')}
                        title={r.emailPaused ? 'DDO emails are paused for this site' : emailPaused ? 'DDO emailing is paused in Settings' : undefined}
                      >
                        Email
                        {emailPaused && <span className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-amber-500" title="DDO emailing is paused in Settings" />}
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <PaginationFooter
        page={props.page}
        perPage={props.perPage}
        total={props.total}
        prevHref={props.page > 1 ? mkPageHref(props.page - 1) : null}
        nextHref={props.page < totalPages ? mkPageHref(props.page + 1) : null}
        onPerPageChange={(v) => setParam({ per_page: String(v), page: '1' })}
        onNavigate={(href) => startTransition(() => router.replace(href, { scroll: false }))}
        busy={isPending}
      />

      {/* Confirm bulk dialog */}
      <AlertDialog open={!!confirm} onOpenChange={(o) => { if (!o && !busy) setConfirm(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm?.mode === 'all_missing'
                ? `Generate ${confirm?.count} missing DDO${confirm?.count === 1 ? '' : 's'}?`
                : confirm?.mode === 'selected'
                ? `Generate ${confirm?.count} selected DDO${confirm?.count === 1 ? '' : 's'}?`
                : confirm?.mode === 'email_all'
                ? `Email ${confirm?.count} current DDO${confirm?.count === 1 ? '' : 's'}?`
                : confirm?.mode === 'email_selected'
                ? `Email ${confirm?.count} selected site${confirm?.count === 1 ? '' : 's'}?`
                : 'Email this DDO?'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.mode === 'all_missing' || confirm?.mode === 'selected' ? (
                <>A fresh DDO (today&rsquo;s issue date, this month&rsquo;s period) is filed for each. Empty-roster sites still
                produce a valid shell. Regenerating a site supersedes its current DDO with a new number.</>
              ) : (
                <>This emails the current DDO PDF to each site&rsquo;s <strong>detachment email</strong> on file. Sites with no
                email on file are skipped (fix the address on the detachment profile). This sends real email to recipients.</>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy} className={TAP_MD}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                if (!confirm) return
                if (confirm.mode === 'all_missing') runBulk('all_missing')
                else if (confirm.mode === 'selected') runBulk('selected', [...selected])
                else if (confirm.mode === 'email_all') runEmail({ kind: 'all' })
                else if (confirm.mode === 'email_selected') runEmail({ kind: 'selected', detachmentIds: [...selected] })
                else if (confirm.mode === 'email_one') runEmail({ kind: 'one', ddoId: confirm.ddoId })
              }}
              disabled={busy}
              className={cn(TAP_MD, 'text-white hover:opacity-90', confirm?.mode?.startsWith('email') ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-blue-600 hover:bg-blue-700')}
            >
              {busy
                ? (confirm?.mode?.startsWith('email') ? 'Emailing…' : 'Generating…')
                : (confirm?.mode?.startsWith('email') ? 'Email' : 'Generate')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
