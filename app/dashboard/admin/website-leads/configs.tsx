'use client'

// app/dashboard/admin/website-leads/configs.tsx
//
// QueuePageConfig builders for Website Leads (Inquiries + Applications).
// Wired into WebsiteLeadsClient.tsx — no data fetching here, just config.

import { useId, useState } from 'react'
import Link from 'next/link'
import StatusPill from '@/components/admin/queue-page/StatusPill'
import type { QueuePageConfig, ColumnDef, FilterBarConfig } from '@/components/admin/queue-page/types'
import type { InquiryRow, ApplicationRow, StatusHistoryEntry } from '@/lib/website-leads/types'
import {
  INQUIRY_TAXONOMY,
  APPLICATION_TAXONOMY,
} from '@/lib/website-leads/types'
import { APPLICANT_DOC_TYPES, docTypeLabel } from '@/lib/website-leads/applicant-documents'
import {
  INQUIRY_ALLOWED,
  APPLICATION_ALLOWED,
  TRANSITIONS_REQUIRING_REASON,
} from '@/lib/website-leads/transitions'
import { decideUndo, formatUndoWindowLeft, rewindTargets } from '@/lib/website-leads/undo'
import { agingLabel, agingTone, type AgingTone } from '@/lib/website-leads/aging'
import type { AllowedTransitions, TransitionResult } from '@/components/admin/queue-page/types'
import type { BulkSelection } from '@/components/admin/queue-page/bulk-selection'
import type { LeadEditFields } from './actions'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

// ── helpers ────────────────────────────────────────────────────────────────

/** Convert Record<string, ReadonlySet<string>> → Record<string, string[]>
 *  (the shell's AllowedTransitions type uses arrays, not Sets). */
function toArrayMap(m: Record<string, ReadonlySet<string>>): AllowedTransitions {
  return Object.fromEntries(
    Object.entries(m).map(([k, v]) => [k, [...v]]),
  )
}

const INQUIRY_ALLOWED_ARRAYS = toArrayMap(INQUIRY_ALLOWED as Record<string, ReadonlySet<string>>)
const APPLICATION_ALLOWED_ARRAYS = toArrayMap(APPLICATION_ALLOWED as Record<string, ReadonlySet<string>>)

const EMPTY_OPTIONAL_REASON = new Set<string>()

const INQUIRY_NO_TRANSITIONS = emptyTransitions(INQUIRY_ALLOWED_ARRAYS)
const APPLICATION_NO_TRANSITIONS = emptyTransitions(APPLICATION_ALLOWED_ARRAYS)

function emptyTransitions(m: AllowedTransitions): AllowedTransitions {
  return Object.fromEntries(Object.keys(m).map((k) => [k, []]))
}

/** A view-only admin's config offers no status moves at all: empty target lists (any status menu or swipe the shell
 *  builds from them has nothing to pick) and a refusing onTransition, so a stray dispatch never reaches the server
 *  action (which would only answer with the edit-gate error). The server gate stays authoritative. */
const TRANSITION_VIEW_ONLY: LeadsWiring['onTransition'] = async () => ({ ok: false, error: 'You have view-only access to Website Leads.' })

/** No type pills and no detachment picker — search only. Wired to a real
 *  server-side query in page.tsx (`?q=`); see lib/website-leads/search.ts for
 *  which columns each tab searches. */
const LEADS_FILTER_CONFIG: FilterBarConfig = {
  search: {
    placeholder: 'Search name, company, email, phone, site…',
    defaultValue: '',
  },
}

// ── Wiring type ────────────────────────────────────────────────────────────

export type LeadsWiring = {
  onTransition: (id: string, from: string, to: string, reason?: string) => Promise<TransitionResult>
  onAssign: (id: string, userId: string | null) => Promise<TransitionResult>
  onEmailProposal: (id: string, opts: { rate: string | null; guards: string | null }) => Promise<{ ok: true; sentAt: string } | { ok: false; error: string }>
  openDoc: (applicationId: string, path: string) => Promise<{ ok: true } | { ok: false; error: string }>
  onBulkScaffold: (ids: string[]) => Promise<{ ok: true; matched: number; created: number; skipped: number } | { ok: false; error: string }>
  onScheduleSurvey: (id: string, args: { date: string; note: string | null }) => Promise<TransitionResult>
  onCancelSurvey: (id: string) => Promise<TransitionResult>
  onUpdateDetails: (id: string, fields: LeadEditFields) => Promise<TransitionResult>
  onDelete: (id: string) => Promise<TransitionResult>
  onUndo: (id: string) => Promise<TransitionResult>
  onRewind: (id: string, to: string) => Promise<TransitionResult>
  canManage: boolean
  /** The viewer may EDIT the Website Leads section (canEditSection). Every row,
   *  bulk and keyboard control that mutates follows it; view-only admins read. */
  canEdit: boolean
  /** The signed-in admin — undo is theirs to use on their own changes. */
  viewerId: string | null
  serverNowMs: number
  admins: { id: string; name: string }[]
  table: 'website_inquiries' | 'website_applications'
}

// ── Aging chip ─────────────────────────────────────────────────────────────

const CLOSED_STATUSES = new Set(['won', 'lost', 'hired', 'rejected'])

const AGING_TONE_CLASS: Record<AgingTone, string> = {
  fresh: 'bg-emerald-50 text-emerald-700',
  warm: 'bg-amber-50 text-amber-700',
  stale: 'bg-red-50 text-red-700',
  closed: 'bg-gray-100 text-gray-500',
}

function AgingChip({ row, nowMs }: { row: InquiryRow | ApplicationRow; nowMs: number }) {
  const tone = agingTone(row.created_at, nowMs, CLOSED_STATUSES.has(row.status))
  return (
    <span
      className={`inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium tabular-nums ${AGING_TONE_CLASS[tone]}`}
      title={`Received ${formatPhtDateTime(row.created_at, 'medium')}`}
    >
      {agingLabel(row.created_at, nowMs)}
    </span>
  )
}

// ── First-touch quick action ───────────────────────────────────────────────

// Both taxonomies give a `new` lead exactly one positive next step (the other
// allowed transition is the negative terminal, which requires a reason and so
// can't be one-click). That single step is what this button fires — the state
// machine in lib/website-leads/transitions.ts stays the source of truth; this
// is a shortcut to a transition the status dropdown already offers, not a new
// path, so status history and audit rows are written exactly as before.
const FIRST_TOUCH: Record<
  LeadsWiring['table'],
  { to: string; label: string; confirmLabel: string; busyLabel: string; title: string }
> = {
  website_inquiries: {
    to: 'contacted',
    label: 'Mark contacted',
    confirmLabel: 'Confirm — mark contacted',
    busyLabel: 'Marking…',
    title: 'Move this inquiry to Contacted',
  },
  website_applications: {
    to: 'screening',
    label: 'Start screening',
    confirmLabel: 'Confirm — start screening',
    busyLabel: 'Starting…',
    title: 'Move this application to Screening',
  },
}

function QuickAdvanceButton({ row, w }: { row: InquiryRow | ApplicationRow; w: LeadsWiring }) {
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  // Only `new` rows have a first touch to make; every other status already has
  // its next step in the inline status pill.
  if (row.status !== 'new') return null
  if (!w.canEdit) return null

  const step = FIRST_TOUCH[w.table]

  async function advance() {
    setBusy(true); setErr(null)
    const r = await w.onTransition(row.id, 'new', step.to)
    setBusy(false)
    // On success the row moves to the next section on refresh — nothing to reset.
    // On failure drop back out of the confirm so the button reads "Retry",
    // same as the Delete confirm below.
    if (!r.ok) { setErr(r.error); setConfirming(false) }
  }

  // Two-stage, in place — the same shape as the Delete confirm below, kept to a
  // single cell's width. Escape backs out, so a stray click costs one keypress.
  if (confirming) {
    return (
      <div
        className="flex flex-col items-start gap-1"
        onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setConfirming(false) } }}
      >
        <div className="flex items-center gap-2">
          <button
            type="button"
            autoFocus
            onClick={advance}
            disabled={busy}
            className={cn(TAP_MD, 'whitespace-nowrap rounded-md border border-amber-300 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-60 disabled:cursor-not-allowed')}
          >
            {busy ? step.busyLabel : step.confirmLabel}
          </button>
          <button
            type="button"
            onClick={() => setConfirming(false)}
            disabled={busy}
            className={cn(TAP_MD, 'text-[11px] text-gray-600 hover:underline disabled:opacity-50')}
          >
            Cancel
          </button>
        </div>
        {err && <span className="text-[11px] leading-tight text-red-600">{err}</span>}
      </div>
    )
  }

  return (
    <div className="flex flex-col items-start gap-1">
      <button
        type="button"
        onClick={() => { setConfirming(true); setErr(null) }}
        disabled={busy}
        title={err ?? step.title}
        className={cn(TAP_MD, 'whitespace-nowrap rounded-md border px-2 py-1 text-xs font-medium transition-colors disabled:opacity-60 disabled:cursor-not-allowed', err
            ? 'border-red-300 bg-red-50 text-red-700 hover:bg-red-100'
            : 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100')}
      >
        {busy ? step.busyLabel : err ? 'Retry' : step.label}
      </button>
      {err && <span className="text-[11px] leading-tight text-red-600">{err}</span>}
    </div>
  )
}

// ── Undo the last status change ────────────────────────────────────────────
//
// The funnels are forward-only, so a misclick on a quick-action button used to
// need a DB edit to reverse. This is the bounded escape hatch: last change
// only, 24h, your own change (Super Admin / Dept Manager may override). All the
// rules live in lib/website-leads/undo.ts and the server re-checks them — this
// only decides what to draw.

function statusLabel(table: LeadsWiring['table'], id: string): string {
  const taxonomy = table === 'website_inquiries' ? INQUIRY_TAXONOMY : APPLICATION_TAXONOMY
  return taxonomy.find((t) => t.id === id)?.label ?? id
}

function UndoLastChangeButton({ row, w }: { row: InquiryRow | ApplicationRow; w: LeadsWiring }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const converted =
    w.table === 'website_inquiries'
      ? (row as InquiryRow).converted != null
      : (row as ApplicationRow).hired_employee_id != null

  const decision = decideUndo({
    table: w.table,
    status: row.status,
    history: row.status_history,
    converted,
    viewerId: w.viewerId,
    canOverride: w.canManage,
    // A render-time snapshot, not Date.now() — a client clock would disagree
    // with the server's and desync on hydration.
    nowMs: w.serverNowMs,
  })

  // Nothing has happened to this lead yet — no affordance, no explanation.
  if (row.status_history.length === 0) return null

  // View-only admins can't undo anything; no button and no "unavailable" noise.
  if (!w.canEdit) return null

  // Say WHY it can't be taken back rather than silently omitting the button,
  // so "there's no undo" never reads as a bug.
  if (!decision.ok) {
    return <p className="text-xs text-gray-400">Undo unavailable — {decision.reason.toLowerCase()}</p>
  }

  async function undo() {
    setBusy(true); setErr(null)
    const r = await w.onUndo(row.id)
    setBusy(false)
    if (!r.ok) setErr(r.error)
  }

  return (
    <div className="flex flex-col items-start gap-1">
      <button
        type="button"
        onClick={undo}
        disabled={busy}
        title={`Put this lead back to ${statusLabel(w.table, decision.to)}`}
        className={cn(TAP_MD, 'rounded border border-gray-300 bg-white px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
      >
        {busy
          ? 'Undoing…'
          : `Undo — back to ${statusLabel(w.table, decision.to)} · ${formatUndoWindowLeft(decision.msLeft)}`}
      </button>
      {decision.applicantWasNotified && (
        <p className="text-xs text-amber-700">
          The applicant was already told they were moved to{' '}
          {statusLabel(w.table, decision.from)} — undoing won&apos;t unsend that.
        </p>
      )}
      {err && <p role="status" aria-live="polite" className="text-xs text-red-600">{err}</p>}
    </div>
  )
}

// ── Assignee picker (inline expanded panel) ────────────────────────────────

function AssigneePicker({
  rowId,
  assignedTo,
  admins,
  onAssign,
  canEdit,
}: {
  rowId: string
  assignedTo: string | null
  admins: { id: string; name: string }[]
  onAssign: (id: string, userId: string | null) => Promise<TransitionResult>
  canEdit: boolean
}) {
  // Instance-scoped, NOT keyed on the row id: the shell renders every expanded
  // panel twice (table view + card view, one hidden by CSS), so a row-keyed id
  // appears twice in the DOM and `htmlFor` binds to whichever came first —
  // often the hidden copy. useId() is unique per component instance and stable
  // across SSR/hydration. Same reasoning at every labelled control below.
  const uid = useId()
  if (!canEdit) {
    // Read-only: say who has it, offer no dropdown (assignLead is edit-gated).
    const name = admins.find((a) => a.id === assignedTo)?.name
    return (
      <div className="flex items-center gap-2">
        <span className="text-xs text-gray-500 shrink-0">Assignee</span>
        <span className="text-xs text-gray-800">{assignedTo ? (name ?? 'Assigned') : 'Unassigned'}</span>
      </div>
    )
  }
  return (
    <div className="flex items-center gap-2">
      <label htmlFor={`${uid}-assignee`} className="text-xs text-gray-500 shrink-0">
        Assignee
      </label>
      <select
        key={assignedTo ?? ''}
        id={`${uid}-assignee`}
        defaultValue={assignedTo ?? ''}
        className={cn(TAP_SELECT_MD, 'rounded border border-gray-300 bg-white px-2 py-1 text-base md:text-xs text-gray-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
        onChange={async (e) => {
          const val = e.currentTarget.value || null
          await onAssign(rowId, val)
        }}
      >
        <option value="">Unassigned</option>
        {admins.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </select>
    </div>
  )
}

// ── Expanded panel (shared by both configs) ────────────────────────────────

function LeadExpanded<TRow extends InquiryRow | ApplicationRow>({
  row,
  w,
  detailLine,
  conversionSlot,
}: {
  row: TRow
  w: LeadsWiring
  detailLine: string | null
  conversionSlot?: React.ReactNode
}) {
  return (
    <div className="space-y-3 px-1 py-2 text-sm">
      <div className="flex flex-wrap gap-4">
        <div>
          <span className="text-xs font-medium text-gray-500 uppercase tracking-wide">Received</span>
          <p className="mt-0.5 text-gray-800"><PhtDateTime value={row.created_at} preset="medium" /></p>
        </div>
        <div>
          <span className="text-xs font-medium text-gray-500 uppercase tracking-wide">Source</span>
          <p className="mt-0.5 text-gray-800">{row.source ?? 'Direct'}</p>
        </div>
      </div>

      {detailLine && (
        <div>
          <span className="text-xs font-medium text-gray-500 uppercase tracking-wide">Details</span>
          <p className="mt-0.5 text-gray-800 whitespace-pre-wrap">{detailLine}</p>
        </div>
      )}

      {conversionSlot}

      <AssigneePicker
        rowId={row.id}
        assignedTo={row.assigned_to}
        admins={w.admins}
        onAssign={w.onAssign}
        canEdit={w.canEdit}
      />

      {row.status_history.length > 0 && (
        <div>
          <span className="text-xs font-medium text-gray-500 uppercase tracking-wide">Status history</span>
          <ol className="mt-1 space-y-1">
            {row.status_history.map((entry: StatusHistoryEntry, i: number) => (
              <li key={i} className="text-xs text-gray-600">
                <span className="font-medium">{entry.from}</span>
                {' → '}
                <span className="font-medium">{entry.to}</span>
                {entry.reason && <span className="text-gray-400"> — {entry.reason}</span>}
                <span className="ml-1 text-gray-400"><PhtDateTime value={entry.at} preset="medium" /></span>
              </li>
            ))}
          </ol>
        </div>
      )}

      <UndoLastChangeButton row={row} w={w} />

      <LeadManageSection row={row} w={w} />
    </div>
  )
}

// ── Manage section (Super Admin / Dept Manager only) ───────────────────────
//
// Inline edit of the lead's submitted details + delete-to-trash. Renders
// nothing for regular admins — the server actions re-check the same gate.

type ManageFieldSpec = {
  key: keyof LeadEditFields
  label: string
  type: 'text' | 'email' | 'number' | 'textarea'
}

const INQUIRY_MANAGE_FIELDS: ManageFieldSpec[] = [
  { key: 'company', label: 'Company', type: 'text' },
  { key: 'contact_person', label: 'Contact person', type: 'text' },
  { key: 'email', label: 'Email', type: 'email' },
  { key: 'phone', label: 'Phone', type: 'text' },
  { key: 'num_guards', label: 'Guards', type: 'number' },
  { key: 'site_details', label: 'Site details', type: 'textarea' },
]

const APPLICATION_MANAGE_FIELDS: ManageFieldSpec[] = [
  { key: 'full_name', label: 'Applicant name', type: 'text' },
  { key: 'mobile', label: 'Mobile', type: 'text' },
  { key: 'position', label: 'Position', type: 'text' },
  { key: 'license_no', label: 'License no.', type: 'text' },
  { key: 'experience', label: 'Experience', type: 'textarea' },
]

// ── Rewind (inside Manage lead — already Super Admin / Dept Manager only) ──
//
// The wider sibling of Undo: step back to ANY earlier status the lead has held,
// with no time limit. Lives next to Edit / Delete because it's the same tier and
// the same kind of power. Only offers statuses EARLIER in the pipeline than the
// current one, so it can never be a forward jump wearing a rewind label.

function RewindControl({ row, w }: { row: InquiryRow | ApplicationRow; w: LeadsWiring }) {
  const uid = useId()
  const [to, setTo] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const targets = rewindTargets(w.table, row.status, row.status_history)
  if (!w.canEdit) return null
  if (targets.length === 0) return null

  const converted =
    w.table === 'website_inquiries'
      ? (row as InquiryRow).converted != null
      : (row as ApplicationRow).hired_employee_id != null
  if (converted) return null

  async function run() {
    if (!to) return
    setBusy(true); setErr(null)
    const r = await w.onRewind(row.id, to)
    setBusy(false)
    if (!r.ok) setErr(r.error)
  }

  return (
    <div className="flex flex-col items-start gap-1">
      <div className="flex items-center gap-2">
        <label htmlFor={`${uid}-rewind`} className="text-xs text-gray-500 shrink-0">
          Rewind to
        </label>
        <select
          id={`${uid}-rewind`}
          value={to}
          disabled={busy}
          onChange={(e) => { setTo(e.currentTarget.value); setErr(null) }}
          className={cn(TAP_SELECT_MD, 'rounded border border-gray-300 bg-white px-2 py-1 text-base md:text-xs text-gray-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
        >
          <option value="">Choose…</option>
          {targets.map((t) => (
            <option key={t} value={t}>{statusLabel(w.table, t)}</option>
          ))}
        </select>
        <button
          type="button"
          onClick={run}
          disabled={busy || !to}
          className={cn(TAP_MD, 'rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed')}
        >
          {busy ? 'Rewinding…' : 'Rewind'}
        </button>
      </div>
      {err && <p role="alert" className="text-xs text-red-600">{err}</p>}
    </div>
  )
}

function LeadManageSection({ row, w }: { row: InquiryRow | ApplicationRow; w: LeadsWiring }) {
  const isInquiry = w.table === 'website_inquiries'
  const specs = isInquiry ? INQUIRY_MANAGE_FIELDS : APPLICATION_MANAGE_FIELDS

  const seedForm = () => {
    const record = row as unknown as Record<string, string | number | null>
    return Object.fromEntries(
      specs.map((f) => [f.key, record[f.key] != null ? String(record[f.key]) : '']),
    ) as Record<string, string>
  }

  const uid = useId()
  const [editing, setEditing] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [form, setForm] = useState<Record<string, string>>(seedForm)

  // Edit details + Rewind need Website Leads edit on top of the manager tier
  // (updateLeadDetails / deleteLead / rewindStatus all call requireSectionEdit).
  if (!w.canManage || !w.canEdit) return null

  async function save() {
    setBusy(true); setErr(null)
    const fields = Object.fromEntries(
      specs.map((f) => [f.key, form[f.key] ?? '']),
    ) as LeadEditFields
    const r = await w.onUpdateDetails(row.id, fields)
    setBusy(false)
    if (!r.ok) { setErr(r.error); return }
    setEditing(false)
  }

  async function doDelete() {
    setBusy(true); setErr(null)
    const r = await w.onDelete(row.id)
    setBusy(false)
    if (!r.ok) { setErr(r.error); setConfirmingDelete(false) }
    // On success the row disappears with the refresh — nothing to reset.
  }

  return (
    <div className="space-y-2 border-t border-gray-100 pt-2 mt-1">
      <span className="text-xs font-medium text-gray-500 uppercase tracking-wide">Manage lead</span>

      {editing ? (
        <div className="space-y-2">
          <div className="grid gap-2 sm:grid-cols-2">
            {specs.map((f) => (
              <div key={f.key} className={`flex flex-col gap-1 ${f.type === 'textarea' ? 'sm:col-span-2' : ''}`}>
                <label htmlFor={`${uid}-manage-${f.key}`} className="text-xs text-gray-500">{f.label}</label>
                {f.type === 'textarea' ? (
                  <textarea
                    id={`${uid}-manage-${f.key}`}
                    rows={3}
                    value={form[f.key] ?? ''}
                    onChange={(e) => setForm((prev) => ({ ...prev, [f.key]: e.target.value }))}
                    className={cn(TAP_MD, 'rounded border border-gray-300 bg-white px-2 py-1 text-base md:text-xs text-gray-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
                  />
                ) : (
                  <input
                    id={`${uid}-manage-${f.key}`}
                    type={f.type}
                    min={f.type === 'number' ? 0 : undefined}
                    step={f.type === 'number' ? 1 : undefined}
                    value={form[f.key] ?? ''}
                    onChange={(e) => setForm((prev) => ({ ...prev, [f.key]: e.target.value }))}
                    className={cn(TAP_MD, 'rounded border border-gray-300 bg-white px-2 py-1 text-base md:text-xs text-gray-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
                  />
                )}
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={save}
              disabled={busy}
              className={cn(TAP_MD, 'rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-60 disabled:cursor-not-allowed')}
            >
              {busy ? 'Saving…' : 'Save changes'}
            </button>
            <button
              type="button"
              onClick={() => { setEditing(false); setErr(null) }}
              disabled={busy}
              className={cn(TAP_MD, 'text-xs text-gray-500 hover:underline disabled:opacity-50')}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : confirmingDelete ? (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs space-y-2">
          <p className="font-medium text-amber-900">
            Delete this {isInquiry ? 'inquiry' : 'application'}? It moves to the Trash with its
            status history intact, and can be restored from there.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={doDelete}
              disabled={busy}
              className={cn(TAP_MD, 'rounded-md bg-red-600 px-3 py-1.5 font-medium text-white hover:bg-red-700 disabled:opacity-60 disabled:cursor-not-allowed')}
            >
              {busy ? 'Deleting…' : 'Move to Trash'}
            </button>
            <button
              type="button"
              onClick={() => setConfirmingDelete(false)}
              disabled={busy}
              className={cn(TAP_MD, 'text-gray-600 hover:underline disabled:opacity-50')}
            >
              Keep it
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <RewindControl row={row} w={w} />
          <button
            type="button"
            onClick={() => { setForm(seedForm()); setEditing(true); setErr(null) }}
            className={cn(TAP_MD, 'rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50')}
          >
            Edit details
          </button>
          <button
            type="button"
            onClick={() => { setConfirmingDelete(true); setErr(null) }}
            className={cn(TAP_MD, 'rounded-md border border-red-300 bg-white px-3 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50')}
          >
            Delete…
          </button>
        </div>
      )}

      {err && <p role="alert" className="text-xs text-red-600">{err}</p>}
    </div>
  )
}

// ── Inquiry config builder ─────────────────────────────────────────────────

export function buildInquiryConfig(w: LeadsWiring): QueuePageConfig<InquiryRow> {
  const columns: ColumnDef<InquiryRow>[] = [
    {
      id: 'date',
      label: 'Date',
      sortable: { key: 'created_at', kind: 'date' },
      render: (r) => (
        <span className="text-xs text-gray-500 whitespace-nowrap"><PhtDateTime value={r.created_at} preset="medium" /></span>
      ),
    },
    {
      id: 'aging',
      label: 'Aging',
      render: (r) => <AgingChip row={r} nowMs={w.serverNowMs} />,
    },
    {
      id: 'company',
      label: 'Company',
      sortable: { key: 'company', kind: 'text' },
      render: (r) => (
        <span className="font-medium text-gray-900">{r.company || '—'}</span>
      ),
    },
    {
      id: 'contact',
      label: 'Contact',
      render: (r) => (
        <div className="min-w-0">
          <p className="truncate font-medium text-gray-800">{r.contact_person || '—'}</p>
          {(r.email || r.phone) && (
            <p className="truncate text-xs text-gray-500">
              {r.email ?? r.phone}
            </p>
          )}
        </div>
      ),
    },
    {
      id: 'num_guards',
      label: 'Guards',
      sortable: { key: 'num_guards', kind: 'number' },
      className: 'text-right',
      thClassName: 'text-right',
      render: (r) => (
        <span className="text-gray-800">{r.num_guards ?? '—'}</span>
      ),
    },
    {
      id: 'site',
      label: 'Site',
      render: (r) => (
        <span className="text-xs text-gray-700 line-clamp-2">{r.site_details ?? '—'}</span>
      ),
    },
    {
      id: 'lang',
      label: 'Lang',
      render: (r) => (
        <span className="text-xs uppercase text-gray-500">{r.lang}</span>
      ),
    },
    {
      id: 'source',
      label: 'Source',
      render: (r) => (
        <span className="text-xs text-gray-500">{r.source ?? 'direct'}</span>
      ),
    },
    {
      id: 'assignee',
      label: 'Assignee',
      render: (r) => (
        r.assignee_name
          ? <span className="text-xs text-gray-800">{r.assignee_name}</span>
          : <span className="text-xs italic text-gray-400">Unassigned</span>
      ),
    },
    {
      // Row actions live in a non-hideable column (queue-shell convention) —
      // the table view doesn't render `mobileFields.actions`.
      id: 'quick',
      label: 'Quick action',
      nonHideable: true,
      render: (r) => <QuickAdvanceButton row={r} w={w} />,
    },
  ]

  return {
    title: 'Inquiries',
    subtitle: 'Website inquiries from potential clients.',
    tableMinWidth: '1200px',
    columnControls: true,
    savedViews: true,
    mobileViewToggle: true,
    desktopCardView: true,
    storageKey: 'website-leads-inquiries',
    // a / f / c fire status transitions; view-only admins get no shortcuts.
    keyboardShortcuts: w.canEdit,
    statusTaxonomy: INQUIRY_TAXONOMY,
    allowedTransitions: w.canEdit ? INQUIRY_ALLOWED_ARRAYS : INQUIRY_NO_TRANSITIONS,
    transitionsRequiringReason: TRANSITIONS_REQUIRING_REASON as Set<string>,
    transitionsWithOptionalReason: EMPTY_OPTIONAL_REASON,
    columns,
    mobileFields: {
      primary: (r, ctx) => (
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-medium text-gray-900 truncate">{r.company || '—'}</span>
          {ctx?.renderStatus?.(r)}
        </div>
      ),
      secondary: (r) => (
        <div className="flex items-center gap-1.5 text-xs text-gray-500">
          <span>{r.contact_person || '—'}</span>
          <span>·</span>
          <span><PhtDateTime value={r.created_at} preset="medium" /></span>
          <AgingChip row={r} nowMs={w.serverNowMs} />
        </div>
      ),
      body: (r) => r.site_details ? (
        <p className="text-xs text-gray-600 line-clamp-2">{r.site_details}</p>
      ) : null,
      // Renders top-right of mobile cards AND desktop card-view tiles, which is
      // where the table's Quick action column has no equivalent.
      actions: (r) => <QuickAdvanceButton row={r} w={w} />,
    },
    filterConfig: LEADS_FILTER_CONFIG,
    onTransition: w.canEdit ? w.onTransition : TRANSITION_VIEW_ONLY,
    bulkActions: w.canEdit ? {
      enabled: true,
      actions: [
        {
          label: 'Scaffold clients',
          tone: 'primary' as const,
          incompatibleKinds: ['new', 'contacted', 'qualified', 'quoted', 'lost'],
          disabledReason: 'Only Won inquiries can be scaffolded into clients — deselect the rest.',
          onBulk: async (selection: BulkSelection) => {
            if (selection.mode !== 'ids') return { ok: false as const, error: 'Unsupported selection mode.' }
            const r = await w.onBulkScaffold(selection.ids)
            if (!r.ok) return { ok: false as const, error: r.error }
            return { ok: true as const, applied: r.matched + r.created }
          },
        },
      ],
    } : undefined,
    expandedContent: (r) => (
      <LeadExpanded row={r} w={w} detailLine={r.site_details} conversionSlot={
        <div className="space-y-3">
          <InquiryConversionCta row={r} />
          <InquiryProposalCta row={r} w={w} />
          <SurveyScheduler key={`${r.id}:${r.survey?.date ?? ''}`} row={r} w={w} />
          <InquiryDedupIndicator row={r} />
        </div>
      } />
    ),
  }
}

// ── Application config builder ─────────────────────────────────────────────

export function buildApplicationConfig(w: LeadsWiring): QueuePageConfig<ApplicationRow> {
  const columns: ColumnDef<ApplicationRow>[] = [
    {
      id: 'date',
      label: 'Date',
      sortable: { key: 'created_at', kind: 'date' },
      render: (r) => (
        <span className="text-xs text-gray-500 whitespace-nowrap"><PhtDateTime value={r.created_at} preset="medium" /></span>
      ),
    },
    {
      id: 'aging',
      label: 'Aging',
      render: (r) => <AgingChip row={r} nowMs={w.serverNowMs} />,
    },
    {
      id: 'applicant',
      label: 'Applicant',
      sortable: { key: 'full_name', kind: 'text' },
      render: (r) => (
        <span className="font-medium text-gray-900">{r.full_name || '—'}</span>
      ),
    },
    {
      id: 'mobile',
      label: 'Mobile',
      render: (r) => (
        <span className="text-xs text-gray-700">{r.mobile || '—'}</span>
      ),
    },
    {
      id: 'position',
      label: 'Position',
      sortable: { key: 'position', kind: 'text' },
      render: (r) => (
        <span className="text-xs text-gray-700">{r.position || '—'}</span>
      ),
    },
    {
      id: 'license',
      label: 'License',
      render: (r) => (
        <span className="text-xs text-gray-500">{r.license_no ?? '—'}</span>
      ),
    },
    {
      id: 'experience',
      label: 'Experience',
      render: (r) => (
        <span className="text-xs text-gray-700 line-clamp-2">{r.experience ?? '—'}</span>
      ),
    },
    {
      id: 'lang',
      label: 'Lang',
      render: (r) => (
        <span className="text-xs uppercase text-gray-500">{r.lang}</span>
      ),
    },
    {
      id: 'source',
      label: 'Source',
      render: (r) => (
        <span className="text-xs text-gray-500">{r.source ?? 'direct'}</span>
      ),
    },
    {
      id: 'assignee',
      label: 'Assignee',
      render: (r) => (
        r.assignee_name
          ? <span className="text-xs text-gray-800">{r.assignee_name}</span>
          : <span className="text-xs italic text-gray-400">Unassigned</span>
      ),
    },
    {
      // See the inquiries config — same convention, different first-touch step.
      id: 'quick',
      label: 'Quick action',
      nonHideable: true,
      render: (r) => <QuickAdvanceButton row={r} w={w} />,
    },
  ]

  return {
    title: 'Applications',
    subtitle: 'Job applications from candidates via the website.',
    tableMinWidth: '1200px',
    columnControls: true,
    savedViews: true,
    mobileViewToggle: true,
    desktopCardView: true,
    storageKey: 'website-leads-applications',
    // a / f / c fire status transitions; view-only admins get no shortcuts.
    keyboardShortcuts: w.canEdit,
    statusTaxonomy: APPLICATION_TAXONOMY,
    allowedTransitions: w.canEdit ? APPLICATION_ALLOWED_ARRAYS : APPLICATION_NO_TRANSITIONS,
    transitionsRequiringReason: TRANSITIONS_REQUIRING_REASON as Set<string>,
    transitionsWithOptionalReason: EMPTY_OPTIONAL_REASON,
    columns,
    mobileFields: {
      primary: (r, ctx) => (
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-medium text-gray-900 truncate">{r.full_name || '—'}</span>
          {ctx?.renderStatus?.(r)}
        </div>
      ),
      secondary: (r) => (
        <div className="flex items-center gap-1.5 text-xs text-gray-500">
          <span>{r.position || '—'}</span>
          <span>·</span>
          <span><PhtDateTime value={r.created_at} preset="medium" /></span>
          <AgingChip row={r} nowMs={w.serverNowMs} />
        </div>
      ),
      body: (r) => r.experience ? (
        <p className="text-xs text-gray-600 line-clamp-2">{r.experience}</p>
      ) : null,
      actions: (r) => <QuickAdvanceButton row={r} w={w} />,
    },
    filterConfig: LEADS_FILTER_CONFIG,
    onTransition: w.canEdit ? w.onTransition : TRANSITION_VIEW_ONLY,
    expandedContent: (r) => (
      <LeadExpanded row={r} w={w} detailLine={r.experience} conversionSlot={
        <>
          <ApplicationConversionCta row={r} />
          <ApplicationSelfServiceSlot row={r} w={w} />
        </>
      } />
    ),
  }
}

// PR6d-1 — per-row conversion CTA / done-chip (spec §5.1 / §5.2). A plain Link
// (no server-action wiring): the conversion + breadcrumb stamping happen on the
// create form. Renders the CTA when eligible & not yet converted, else a
// "done ✓" chip deep-linking to the created record (spec §4 idempotency rule).
// PR6d-5: extended to show a "Client ready ✓" scaffold chip + carry client_id
// in the CTA href when a bulk scaffold has already been run.
function InquiryConversionCta({ row }: { row: InquiryRow }) {
  if (row.converted) {
    return (
      <div className="flex items-center gap-2">
        <StatusPill tone="deployed" label="Converted ✓" definition="This inquiry was converted to a client + detachment" />
        <Link
          href={`/dashboard/admin/clients/detachments/${row.converted.detachment_id}`}
          className={cn(TAP_MD, 'inline-flex items-center text-xs font-medium text-blue-600 hover:underline')}
        >
          {row.converted_detachment_name ?? 'View detachment'} →
        </Link>
      </div>
    )
  }
  if (row.status !== 'won') return null
  const href = row.client_scaffold
    ? `/dashboard/admin/clients/detachments/new?from_inquiry=${row.id}&client_id=${row.client_scaffold.client_id}`
    : `/dashboard/admin/clients/detachments/new?from_inquiry=${row.id}`
  return (
    <div className="space-y-1.5">
      {row.client_scaffold && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center rounded bg-emerald-50 px-1.5 py-0.5 font-medium text-emerald-700">
            Client ready ✓ {row.client_scaffold.matched ? '(matched)' : '(created)'}
          </span>
          <span className="text-gray-700">{row.client_scaffold.client_name}</span>
        </div>
      )}
      <Link
        href={href}
        className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md bg-green-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-green-700')}
      >
        Create client + detachment →
      </Link>
    </div>
  )
}

function ApplicationConversionCta({ row }: { row: ApplicationRow }) {
  if (row.hired_employee_id) {
    return (
      <div className="flex items-center gap-2">
        <StatusPill tone="deployed" label="Added to employees ✓" definition="This applicant was added to the employees masterlist" />
        <Link
          href={`/dashboard/admin/human-resources/employees/${row.hired_employee_id}`}
          className={cn(TAP_MD, 'inline-flex items-center text-xs font-medium text-blue-600 hover:underline')}
        >
          {row.hired_employee_name ?? 'View employee'} →
        </Link>
      </div>
    )
  }
  if (row.status !== 'hired') return null
  return (
    <Link
      href={`/dashboard/admin/human-resources/employees/new?from_application=${row.id}`}
      className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md bg-green-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-green-700')}
    >
      Add to employees →
    </Link>
  )
}

// PR6d-4 — self-service status slot (offer accepted chip + uploaded documents).
// Rendered below ApplicationConversionCta in the expanded application panel.
function ApplicationSelfServiceSlot({ row, w }: { row: ApplicationRow; w: LeadsWiring }) {
  const [openingPath, setOpeningPath] = useState<string | null>(null)
  const [docError, setDocError] = useState<string | null>(null)

  if (!row.offer_accepted_at && row.documents.length === 0) return null

  // Format offer_accepted_at in PHT — mirror InquiryProposalCta's pattern
  // (toLocaleDateString with timeZone: 'Asia/Manila', per CLAUDE.md invariant #5).
  const offerDateDisplay = row.offer_accepted_at
    ? new Date(row.offer_accepted_at).toLocaleDateString('en-PH', {
        timeZone: 'Asia/Manila',
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      })
    : null

  async function handleOpenDoc(path: string) {
    setDocError(null)
    setOpeningPath(path)
    const result = await w.openDoc(row.id, path)
    setOpeningPath(null)
    if (!result.ok) setDocError(result.error)
  }

  return (
    <div className="space-y-2 border-t border-gray-100 pt-2 mt-1">
      <span className="text-xs font-medium text-gray-500 uppercase tracking-wide">Applicant self-service</span>

      {/* Offer accepted chip */}
      {offerDateDisplay && (
        <div>
          <StatusPill
            tone="deployed"
            label={`Offer accepted ✓ · ${offerDateDisplay}`}
            definition="The applicant accepted the job offer via the applicant portal"
          />
        </div>
      )}

      {/* Uploaded documents — grouped by slot type */}
      {row.documents.length > 0 && (() => {
        const n = row.documents.length
        const countLabel = n === 1 ? '1 document uploaded' : `${n} documents uploaded`

        // Build a map: known slot key → docs in that slot (in arrival order)
        const byType = new Map<string, typeof row.documents>()
        const otherDocs: typeof row.documents = []
        for (const d of row.documents) {
          const knownKey = APPLICANT_DOC_TYPES.find((t) => t.key === d.type)?.key
          if (knownKey) {
            const arr = byType.get(knownKey) ?? []
            arr.push(d)
            byType.set(knownKey, arr)
          } else {
            otherDocs.push(d)
          }
        }

        // Render a slot group: heading + buttons
        function DocGroup({ label, docs }: { label: string; docs: typeof row.documents }) {
          return (
            <div className="space-y-1">
              <p className="text-xs font-medium text-gray-600">{label}</p>
              <ul className="flex flex-wrap gap-2">
                {docs.map((doc) => (
                  <li key={doc.path}>
                    {!w.canEdit ? (
                      // getApplicantDocumentSignedUrl is edit-gated (these are IDs/CVs).
                      <span className="text-xs text-gray-600" title="Opening applicant documents needs Website Leads edit access">{doc.name}</span>
                    ) : (
                    <button
                      type="button"
                      disabled={openingPath === doc.path}
                      onClick={() => handleOpenDoc(doc.path)}
                      className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md border border-blue-600 px-3 py-1.5 text-xs font-medium text-blue-600 hover:bg-blue-50 disabled:opacity-60 disabled:cursor-not-allowed')}
                    >
                      {openingPath === doc.path ? 'Opening…' : `↓ ${doc.name}`}
                    </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )
        }

        return (
          <div className="space-y-2">
            <p className="text-xs text-gray-500">{countLabel}</p>
            {/* Known slots in canonical order */}
            {APPLICANT_DOC_TYPES.map((slot) => {
              const docs = byType.get(slot.key)
              if (!docs || docs.length === 0) return null
              return <DocGroup key={slot.key} label={docTypeLabel(slot.key, 'en')} docs={docs} />
            })}
            {/* Unknown / legacy types */}
            {otherDocs.length > 0 && (
              <DocGroup label="Other" docs={otherDocs} />
            )}
            {docError && (
              <p role="alert" className="text-xs text-red-600">{docError}</p>
            )}
          </div>
        )
      })()}
    </div>
  )
}

// PR6d-2 — proposal download + email CTA for qualified/quoted/won inquiries.
// Renders below InquiryConversionCta in the expanded panel.

// 'lost' is deliberately excluded — proposals aren't sent to closed-lost inquiries.
const INQUIRY_PROPOSAL_ELIGIBLE = new Set(['qualified', 'quoted', 'won'])

function InquiryProposalCta({ row, w }: { row: InquiryRow; w: LeadsWiring }) {
  // All hooks must be called unconditionally before any early return (Rules of Hooks).
  const uid = useId()
  const [rate, setRate] = useState('')
  const [guards, setGuards] = useState(row.num_guards != null ? String(row.num_guards) : '')
  const [sending, setSending] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'ok'; msg: string } | { kind: 'err'; msg: string } | null>(null)
  const [localSentAt, setLocalSentAt] = useState<string | null>(null)

  if (!INQUIRY_PROPOSAL_ELIGIBLE.has(row.status)) return null

  // Build the PDF URL — include pricing params only when rate is filled
  const pdfUrl = (() => {
    const base = `/dashboard/admin/website-leads/proposal-pdf?id=${row.id}`
    if (!rate.trim()) return base
    return `${base}&rate=${encodeURIComponent(rate)}&guards=${encodeURIComponent(guards)}`
  })()

  const hasEmail = !!(row.email?.trim())

  async function handleEmail() {
    setFeedback(null)
    setSending(true)
    const result = await w.onEmailProposal(row.id, {
      rate: rate.trim() || null,
      guards: guards.trim() || null,
    })
    setSending(false)
    if (result.ok) {
      setFeedback({ kind: 'ok', msg: 'Sent ✓' })
      setLocalSentAt(result.sentAt)
    } else {
      setFeedback({ kind: 'err', msg: result.error })
    }
  }

  // Prefer the DB value; fall back to the sentAt returned by the action so the
  // chip appears immediately (before the refresh completes).
  const effectiveSentAt = row.proposal_sent_at ?? localSentAt
  // Format the proposal_sent_at timestamp for display (CLAUDE.md invariant: always pass timeZone for timestamps in client components)
  const sentAtDisplay = effectiveSentAt
    ? new Date(effectiveSentAt).toLocaleDateString('en-PH', {
        timeZone: 'Asia/Manila',
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      })
    : null

  return (
    <div className="space-y-2 border-t border-gray-100 pt-2 mt-1">
      <span className="text-xs font-medium text-gray-500 uppercase tracking-wide">Proposal</span>

      {/* Rate + guards inputs */}
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor={`${uid}-rate`} className="text-xs text-gray-500">
            ₱ per guard / month
          </label>
          <input
            id={`${uid}-rate`}
            type="number"
            min="0"
            step="1"
            value={rate}
            onChange={(e) => setRate(e.target.value)}
            placeholder="e.g. 15000"
            className={cn(TAP_MD, 'w-36 rounded border border-gray-300 bg-white px-2 py-1 text-base md:text-xs text-gray-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${uid}-guards`} className="text-xs text-gray-500">
            Guards
          </label>
          <input
            id={`${uid}-guards`}
            type="number"
            min="1"
            step="1"
            value={guards}
            onChange={(e) => setGuards(e.target.value)}
            placeholder="e.g. 5"
            className={cn(TAP_MD, 'w-24 rounded border border-gray-300 bg-white px-2 py-1 text-base md:text-xs text-gray-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
          />
          <span className="text-xs text-muted-foreground">Used only when a rate is set.</span>
        </div>
      </div>

      {/* CTAs */}
      <div className="flex flex-wrap items-center gap-3">
        {/* Download link */}
        <a
          href={pdfUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md border border-blue-600 px-3 py-1.5 text-xs font-medium text-blue-600 hover:bg-blue-50')}
        >
          Download proposal (PDF)
        </a>

        {/* Email button */}
        {!w.canEdit ? null : hasEmail ? (
          <button
            type="button"
            disabled={sending}
            onClick={handleEmail}
            className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-60 disabled:cursor-not-allowed')}
          >
            {sending ? 'Sending…' : `Email proposal to ${row.contact_person || row.email}`}
          </button>
        ) : (
          <span className="text-xs text-gray-400 italic">No email on file</span>
        )}
      </div>

      {/* Inline feedback */}
      {feedback?.kind === 'ok' && (
        <p role="status" aria-live="polite" className="text-xs text-green-700">{feedback.msg}</p>
      )}
      {feedback?.kind === 'err' && (
        <p role="alert" className="text-xs text-red-600">{feedback.msg}</p>
      )}

      {/* "Emailed ✓" chip — informational, re-send still available */}
      {sentAtDisplay && (
        <StatusPill
          tone="deployed"
          label={`Emailed ✓ ${sentAtDisplay}`}
          definition={`Proposal last emailed on ${sentAtDisplay}`}
        />
      )}
    </div>
  )
}

// PR6d-5 — advisory duplicate-inquiry indicator. Read-only signal: never auto-merges.
// Data computed server-side in page.tsx via buildDuplicateMap.
function InquiryDedupIndicator({ row }: { row: InquiryRow }) {
  if (!row.duplicates || row.duplicates.length === 0) return null
  const n = row.duplicates.length
  return (
    <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs">
      <p className="font-medium text-amber-800">
        ⚠ Possible duplicate of {n} other {n === 1 ? 'inquiry' : 'inquiries'} from this company/email
      </p>
      <ul className="mt-1 space-y-0.5">
        {row.duplicates.slice(0, 5).map((d) => (
          <li key={d.id}>
            <Link href={`?tab=inquiries&row=${d.id}`} className={cn(TAP_MD, 'inline-flex items-center md:inline text-amber-700 hover:underline')}>
              {d.company} — {d.status}
            </Link>
          </li>
        ))}
        {n > 5 && <li className="text-amber-600">+{n - 5} more</li>}
      </ul>
    </div>
  )
}

// PR6d-5 — site-survey scheduler. Renders for qualified/quoted/won inquiries.
// Stamps/clears meta.survey via server actions; re-arms reminder on reschedule.
const INQUIRY_SURVEY_ELIGIBLE = new Set(['qualified', 'quoted', 'won'])

function SurveyScheduler({ row, w }: { row: InquiryRow; w: LeadsWiring }) {
  const [editing, setEditing] = useState(false)
  const [date, setDate] = useState(row.survey?.date ?? '')
  const [note, setNote] = useState(row.survey?.note ?? '')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  if (!INQUIRY_SURVEY_ELIGIBLE.has(row.status)) return null
  // View-only: nothing to request when none is booked (scheduleSurvey is edit-gated).
  if (!w.canEdit && !row.survey) return null
  // Server-computed (w.serverNowMs) — never derive from Date.now() here, or
  // the server HTML and the device clock can disagree and fail hydration.
  const today = new Date(w.serverNowMs + 8 * 3600 * 1000).toISOString().slice(0, 10)

  async function save() {
    if (!date) { setErr('Pick a date.'); return }
    setBusy(true); setErr(null)
    const r = await w.onScheduleSurvey(row.id, { date, note: note.trim() || null })
    setBusy(false)
    if (!r.ok) { setErr(r.error); return }
    setEditing(false)
  }
  async function cancel() {
    setBusy(true); setErr(null)
    const r = await w.onCancelSurvey(row.id)
    setBusy(false)
    if (!r.ok) { setErr(r.error); return }
    setDate(''); setNote(''); setEditing(false)
  }

  if (row.survey && (!editing || !w.canEdit)) {
    return (
      <div className="rounded-md border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs space-y-1">
        <p className="font-medium text-indigo-800">📅 Site survey scheduled — {row.survey.date}</p>
        {row.survey.note && <p className="text-indigo-700 whitespace-pre-wrap">{row.survey.note}</p>}
        <div className="flex flex-wrap items-center gap-3 pt-1">
          <a href={`/dashboard/admin/website-leads/survey-ics?id=${row.id}`} className={cn(TAP_MD, 'inline-flex items-center font-medium text-indigo-700 hover:underline')}>Download .ics</a>
          {w.canEdit && <button type="button" onClick={() => setEditing(true)} className={cn(TAP_MD, 'text-indigo-700 hover:underline')}>Reschedule</button>}
          {w.canEdit && <button type="button" onClick={cancel} disabled={busy} className={cn(TAP_MD, 'text-red-600 hover:underline disabled:opacity-50')}>Cancel survey</button>}
        </div>
        {err && <p className="text-red-600">{err}</p>}
      </div>
    )
  }
  return (
    <div className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs space-y-2">
      <p className="font-medium text-gray-700">{row.survey ? 'Reschedule site survey' : 'Request site survey'}</p>
      <div className="flex flex-wrap items-center gap-2">
        <input type="date" min={today} value={date} onChange={(e) => setDate(e.currentTarget.value)} className={cn(TAP_MD, 'rounded border border-gray-300 px-2 py-1 text-base md:text-xs')} />
        <input type="text" value={note} onChange={(e) => setNote(e.currentTarget.value)} placeholder="Note (optional)" className={cn(TAP_MD, 'flex-1 min-w-[140px] rounded border border-gray-300 px-2 py-1 text-base md:text-xs')} />
        <button type="button" onClick={save} disabled={busy} className={cn(TAP_MD, 'rounded bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-700 disabled:opacity-50')}>{busy ? 'Saving…' : 'Save'}</button>
        {row.survey && <button type="button" onClick={() => setEditing(false)} className={cn(TAP_MD, 'text-gray-500 hover:underline')}>Back</button>}
      </div>
      {err && <p className="text-red-600">{err}</p>}
    </div>
  )
}
