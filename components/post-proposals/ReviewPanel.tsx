// components/post-proposals/ReviewPanel.tsx — the admin's approve/reject
// surface for a `submitted` post proposal. Mounted by
// app/.../posts/PendingChangesPanel.tsx (a Server Component) below the live
// editor.
//
// RSC boundary: every prop here is plain data — the proposal + its items,
// the live posts, the IDOF ledger, the area list, a todayStr, a plain
// `{id,label}[]` idofOptions list (never the raw IdofEntry rows dressed up
// as options — that would be fine too since IdofEntry is plain data, but the
// page builds the label server-side so this file doesn't need date-format
// helpers), the detachmentId, a canEdit boolean and an optional backHref
// string. No function crosses the boundary. Every write
// (linkProposalIdof / approveProposal / rejectProposal) is imported and
// called directly from here, exactly like ProposalEditor.tsx.
//
// When hours change and no IDOF is linked, one is pre-selected and linked by
// the approval itself. The DAR tick starts off: the stored enable_dar is a
// column default, not somebody's choice.
//
// Approve is gated on BOTH `evaluateGate(...).canApprove` (the IDOF
// reconciliation the reviewer can see and reason about) AND
// `validateProposal(...)` (structural rules — e.g. a `create` item with an
// empty `days_active` — that the RPC hard-rejects but that evaluateGate does
// not check). Skipping the second means the panel can promise an approval
// the database then refuses.
'use client'

import { useMemo, useState } from 'react'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { toast } from 'sonner'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Textarea } from '@/components/ui/textarea'
import { TAP_MD, TAP_SELECT_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { IdofEntry } from '@/types/master-lists'
import type { DetachmentArea } from '@/lib/detachment-areas/types'
import type { CommandRole, LivePost, Proposal, ProposalItem, Weekday } from '@/lib/post-proposals/types'
import { PhtDate } from '@/components/datetime/PhtDate'
import { evaluateGate, suggestIdofEntryId } from '@/lib/post-proposals/gate'
import { validateProposal } from '@/lib/post-proposals/validate'
import { summarizeDiff, describeDiff } from '@/lib/post-proposals/diff'
import { DAR_ON_NO_POSTS_TEXT, DAR_TICK_TEXT, ENABLE_DAR_NO_POSTS_TEXT, leavesDarWithoutPosts } from '@/lib/post-proposals/dar-posts'
import { approveProposal, rejectProposal, linkProposalIdof } from '@/lib/post-proposals/actions'
import { ReconciliationCounter } from './ReconciliationCounter'
import { KindChip } from './ProposalRow'

export type ReviewPanelProps = {
  proposal: Proposal
  live: LivePost[]
  idofs: IdofEntry[]
  areas: DetachmentArea[]
  todayStr: string
  idofOptions: { id: string; label: string }[]
  detachmentId: string
  canEdit: boolean
  /** detachments.is_dar_enabled: whether DAR is already on at the site. */
  darOn: boolean
  backHref?: string
}

// ---------------------------------------------------------------------
// Field-level diff — mirrors lib/post-proposals/apply-preview.ts's
// applyItemsToPosts COALESCE rules exactly (five fields fall back to the
// live post when null on an `update` item; five apply unconditionally so a
// proposal can clear them). A `create` item has no live baseline, so every
// field it carries is shown as a change.
// ---------------------------------------------------------------------

type ItemFields = {
  post_code: string; post_name: string; shift_filter: string; days_active: Weekday[]
  post_type: string; command_role: CommandRole
  ds_start: string | null; ds_end: string | null; ns_start: string | null; ns_end: string | null
  area_name: string | null
}

function fieldsFromLive(live: LivePost): ItemFields {
  return {
    post_code: live.post_code, post_name: live.post_name, shift_filter: live.shift_filter,
    days_active: live.days_active, post_type: live.post_type, command_role: live.command_role,
    ds_start: live.ds_start, ds_end: live.ds_end, ns_start: live.ns_start, ns_end: live.ns_end,
    area_name: live.area_name ?? null,
  }
}

function fieldsFromItem(item: ProposalItem, live: LivePost | null): ItemFields {
  if (live) {
    return {
      // A post coming back keeps its own code.
      post_code: item.op === 'reactivate' ? live.post_code : item.post_code ?? live.post_code,
      post_name: item.post_name ?? live.post_name,
      shift_filter: item.shift_filter ?? live.shift_filter,
      days_active: item.days_active ?? live.days_active,
      post_type: item.post_type ?? live.post_type,
      command_role: item.command_role,
      ds_start: item.ds_start, ds_end: item.ds_end, ns_start: item.ns_start, ns_end: item.ns_end,
      area_name: item.area_id === null ? item.area_name : item.area_name ?? live.area_name ?? null,
    }
  }
  return {
    post_code: item.post_code, post_name: item.post_name, shift_filter: item.shift_filter,
    days_active: item.days_active, post_type: item.post_type, command_role: item.command_role,
    ds_start: item.ds_start, ds_end: item.ds_end, ns_start: item.ns_start, ns_end: item.ns_end,
    area_name: item.area_name,
  }
}

const COMMAND_ROLE_LABEL: Record<string, string> = { dc: 'Detachment Commander', adc: 'Assistant DC' }
function commandRoleLabel(v: CommandRole): string { return v ? (COMMAND_ROLE_LABEL[v] ?? v) : '—' }
function daysLabel(days: Weekday[]): string { return days.length ? days.map(d => d.slice(0, 3).replace(/^./, c => c.toUpperCase())).join(', ') : '—' }
function windowLabel(start: string | null, end: string | null): string { return start && end ? `${start}–${end}` : '—' }

const SIMPLE_FIELDS: { key: 'post_code' | 'post_name' | 'shift_filter' | 'post_type' | 'days_active' | 'command_role' | 'area_name'; label: string }[] = [
  { key: 'post_code', label: 'Code' },
  { key: 'post_name', label: 'Name' },
  { key: 'shift_filter', label: 'Shift' },
  { key: 'post_type', label: 'Type' },
  { key: 'days_active', label: 'Days' },
  { key: 'command_role', label: 'Command role' },
  { key: 'area_name', label: 'Area' },
]

function fieldText(key: (typeof SIMPLE_FIELDS)[number]['key'], fields: ItemFields): string {
  if (key === 'days_active') return daysLabel(fields.days_active)
  if (key === 'command_role') return commandRoleLabel(fields.command_role)
  return fields[key] ?? '—'
}

type FieldRow = { label: string; before: string; after: string }

/** For a `create` or `reactivate` item every field is shown; for an `update`
 *  item only the fields that actually changed vs. the live post are shown. */
function changedRowsForItem(item: ProposalItem, live: LivePost | null): FieldRow[] {
  const showAll = item.op === 'create' || item.op === 'reactivate'
  const before = live ? fieldsFromLive(live) : null
  const after = fieldsFromItem(item, live)
  const rows: FieldRow[] = []
  for (const { key, label } of SIMPLE_FIELDS) {
    const beforeVal = before ? fieldText(key, before) : '—'
    const afterVal = fieldText(key, after)
    if (showAll || beforeVal !== afterVal) rows.push({ label, before: beforeVal, after: afterVal })
  }
  const beforeDs = before ? windowLabel(before.ds_start, before.ds_end) : '—'
  const afterDs = windowLabel(after.ds_start, after.ds_end)
  if (showAll || beforeDs !== afterDs) rows.push({ label: 'Day-shift window', before: beforeDs, after: afterDs })
  const beforeNs = before ? windowLabel(before.ns_start, before.ns_end) : '—'
  const afterNs = windowLabel(after.ns_start, after.ns_end)
  if (showAll || beforeNs !== afterNs) rows.push({ label: 'Night-shift window', before: beforeNs, after: afterNs })
  return rows
}

function ItemDiffCard({ item, live }: { item: ProposalItem; live: LivePost | null }) {
  const [open, setOpen] = useState(false)
  const displayFields = item.op === 'deactivate' ? (live ? fieldsFromLive(live) : null) : fieldsFromItem(item, live)
  const title = displayFields ? `${displayFields.post_code || '(no code)'} — ${displayFields.post_name || '(no name)'}` : item.post_code
  const rows = item.op === 'deactivate' ? [] : changedRowsForItem(item, live)

  return (
    <li className="rounded-lg border border-zinc-200">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className={cn(TAP_MD, 'flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm')}
        aria-expanded={open}
      >
        <span className="flex items-center gap-2">
          <KindChip kind={item.op} />
          <span className="font-medium text-zinc-900">{title}</span>
        </span>
        <span className="text-xs text-zinc-500">{open ? 'Hide' : 'Show'} details</span>
      </button>
      {open && (
        <div className="border-t border-zinc-100 px-3 py-2">
          {item.op === 'deactivate' ? (
            <p className="text-sm text-zinc-700">
              Reason: <span className="text-zinc-900">{item.note ?? '(none)'}</span>
            </p>
          ) : rows.length === 0 ? (
            <p className="text-xs text-zinc-500">No field changes (rename/no-op).</p>
          ) : (
            <>
            {item.op === 'reactivate' && <p className="pb-1 text-xs text-muted-foreground">This deactivated post comes back with these details.</p>}
            <table className="w-full text-xs">
              <thead className="text-zinc-500">
                <tr>
                  <th className="py-1 pr-2 text-left font-medium">Field</th>
                  <th className="py-1 pr-2 text-left font-medium">Before</th>
                  <th className="py-1 text-left font-medium">After</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.label} className="border-t border-zinc-100">
                    <td className="py-1 pr-2 text-zinc-500">{r.label}</td>
                    <td className="py-1 pr-2 text-zinc-700">{r.before}</td>
                    <td className="py-1 font-medium text-zinc-900">{r.after}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </>
          )}
        </div>
      )}
    </li>
  )
}

export function ReviewPanel(props: ReviewPanelProps) {
  const { proposal, live, idofs, todayStr, idofOptions, canEdit, darOn, backHref } = props
  const safeRefresh = useSafeRefresh()

  const liveById = useMemo(() => new Map(live.map(p => [p.id, p])), [live])

  // What the request has linked, and what the select shows: they differ only while a pre-selection waits for the approval.
  // Undefined: a link call's answer was lost, so what is linked is unknown and the approval sends what the select shows.
  const [linkedIdofId, setLinkedIdofId] = useState<string | null | undefined>(proposal.idof_entry_id)
  // The revision on screen, which approval is held to. Our own IDOF link moves it without changing what is shown, so remember where it
  // went until the props catch up (the queue's expanded panel never re-reads them).
  const [moved, setMoved] = useState<{ from: string; to: string } | null>(null)
  const version = moved?.from === proposal.updated_at ? moved.to : proposal.updated_at
  const noteVersion = (to: string) => setMoved({ from: proposal.updated_at, to })
  // What the select starts from: the linked IDOF, else the one the approval would link.
  const shownIdof = () => proposal.idof_entry_id
    ?? (evaluateGate({ live, items: proposal.items, idofs, todayStr, idofLinked: false }).hoursChanged ? suggestIdofEntryId(idofs, todayStr) : null)
  const [idofEntryId, setIdofEntryId] = useState<string | null>(shownIdof)
  // A refresh can bring a version that is not from our own link: somebody else wrote it, so show what is attached now.
  const [seenVersion, setSeenVersion] = useState(proposal.updated_at)
  if (proposal.updated_at !== seenVersion) {
    setSeenVersion(proposal.updated_at)
    if (proposal.updated_at !== moved?.to) {
      setLinkedIdofId(proposal.idof_entry_id)
      setIdofEntryId(shownIdof())
    }
  }
  const [darTicked, setDarTicked] = useState(false)
  const enableDar = darTicked && !darOn
  const [rejecting, setRejecting] = useState(false)
  const [rejectReason, setRejectReason] = useState('')
  const [busy, setBusy] = useState<'approve' | 'reject' | 'link' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const gate = useMemo(
    () => evaluateGate({ live, items: proposal.items, idofs, todayStr, idofLinked: !!idofEntryId }),
    [live, proposal.items, idofs, todayStr, idofEntryId],
  )
  const issues = useMemo(() => validateProposal(live, proposal.items), [live, proposal.items])

  const diffSummary = useMemo(() => summarizeDiff(live, proposal.items), [live, proposal.items])
  const headline = describeDiff(diffSummary)

  const noChanges = proposal.items.length === 0
  // Same rule as approveProposal: a site with DAR on (already, or ticked here) keeps at least one active post.
  const noPostsForDar = leavesDarWithoutPosts({ live, items: proposal.items, darOn, enableDar })
  const canApprove = canEdit && !noChanges && !noPostsForDar && gate.canApprove && issues.length === 0

  // Each catch below: a server-action call that REJECTS must not escape the handler, or the page falls to the error screen with the busy flag stuck (h34).
  // The write may have landed, so show the fixed note, unlock, and re-read once (never after a signed-out rejection).

  async function handleLinkIdof(value: string) {
    setActionError(null)
    setBusy('link')
    const nextId = value === '' ? null : value
    try {
      const res = await linkProposalIdof(proposal.id, nextId, version)
      const refreshOwed = noteServerReached() // as in handleApprove
      if (!res.ok && refreshOwed) await safeRefresh()
      setBusy(null)
      if (!res.ok) { setActionError(res.error); return }
      setIdofEntryId(nextId)
      setLinkedIdofId(nextId)
      if (res.data.updatedAt) noteVersion(res.data.updatedAt)
      toast.success(nextId ? 'IDOF linked.' : 'IDOF unlinked.')
    } catch (e) {
      setLinkedIdofId(undefined)
      addBreadcrumbLazy('action.rejected', 'post-proposals:link')
      setActionError(actionFailureText(e, nextId ? maybeDoneText('Link', 'linked') : maybeDoneText('Unlink', 'unlinked')))
      setBusy(null)
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  }

  async function handleApprove() {
    setActionError(null)
    setBusy('approve')
    try {
      const res = await approveProposal(proposal.id, { enableDar, idofEntryId: idofEntryId === linkedIdofId ? null : idofEntryId, expectedUpdatedAt: version })
      // Refused after the link was written: go on from the version it left, or the next try reads as "changed".
      if (!res.ok && res.updatedAt) { noteVersion(res.updatedAt); setLinkedIdofId(idofEntryId) }
      // The server answered. An ok approve already revalidated this page (queue, posts page), so no second refresh; after a returned
      // error it runs the recovery refresh an earlier rejected call may owe.
      const refreshOwed = noteServerReached()
      if (!res.ok && refreshOwed) await safeRefresh()
      setBusy(null)
      if (!res.ok) { setActionError(res.error); return }
      toast.success('Proposal approved.')
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'post-proposals:approve')
      setActionError(actionFailureText(e, maybeDoneText('Approve', 'approved')))
      setBusy(null)
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  }

  async function handleReject() {
    const trimmed = rejectReason.trim()
    if (!trimmed) { setActionError('A reason is required to reject a proposal.'); return }
    setActionError(null)
    setBusy('reject')
    try {
      const res = await rejectProposal(proposal.id, trimmed)
      const refreshOwed = noteServerReached() // as in handleApprove: an ok reject revalidated this page
      if (!res.ok && refreshOwed) await safeRefresh()
      setBusy(null)
      if (!res.ok) { setActionError(res.error); return }
      toast.success('Proposal rejected.')
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'post-proposals:reject')
      setActionError(actionFailureText(e, maybeDoneText('Reject', 'rejected')))
      setBusy(null)
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  }

  return (
    <section className="space-y-4 rounded-lg border border-amber-200 bg-amber-50/40 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-zinc-900">Pending post proposal — {headline}</h3>
          <p className="text-xs text-zinc-500">
            Submitted <PhtDate instant={proposal.submitted_at ?? proposal.created_at} month="short" />
          </p>
        </div>
        {backHref && (
          <Link href={backHref} className={cn('inline-flex items-center text-xs text-blue-700 underline hover:text-blue-900', TAP_MD)}>
            ← Back to queue
          </Link>
        )}
      </div>

      <ul className="space-y-1.5">
        {proposal.items.map(item => (
          <ItemDiffCard key={item.clientKey} item={item} live={item.post_id ? liveById.get(item.post_id) ?? null : null} />
        ))}
      </ul>

      <ReconciliationCounter gate={gate} />

      {issues.length > 0 && (
        <div className="rounded-md border border-rose-200 bg-rose-50 p-2">
          <p className="mb-1 text-xs font-medium text-rose-800">
            {issues.length} issue{issues.length === 1 ? '' : 's'} block approval — the database would refuse this proposal as written:
          </p>
          <ul className="space-y-0.5">
            {issues.map((iss, idx) => (
              <li key={idx} className="text-xs text-rose-700">{iss.message}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 rounded-md border border-zinc-200 bg-white p-2">
        <label htmlFor={`idof-link-${proposal.id}`} className="text-xs font-medium text-zinc-700">Linked IDOF</label>
        <select
          id={`idof-link-${proposal.id}`}
          value={idofEntryId ?? ''}
          disabled={!canEdit || busy !== null}
          onChange={e => handleLinkIdof(e.target.value)}
          className={cn(TAP_SELECT_MD, 'rounded border border-zinc-300 px-1 text-xs md:text-sm')}
        >
          <option value="">— none —</option>
          {idofOptions.map(o => (
            <option key={o.id} value={o.id}>{o.label}</option>
          ))}
        </select>
        <Link
          href={`/dashboard/admin/clients/detachments/${props.detachmentId}/idofs/new?fromProposal=${proposal.id}`}
          className={cn(TAP_MD, 'inline-flex items-center rounded px-2 text-xs font-medium text-blue-700 underline hover:text-blue-900')}
        >
          File IDOF
        </Link>
        {idofEntryId && idofEntryId !== linkedIdofId && (
          <span className="text-xs text-muted-foreground">Pre-selected. It is linked when you approve.</span>
        )}
      </div>

      {!darOn && (
        <label className={cn(TAP_MD, 'flex w-fit items-center gap-2 text-sm text-zinc-700')}>
          <Checkbox
            className={TAP_SLOP_FIXED_MD}
            checked={darTicked}
            disabled={!canEdit || busy !== null}
            onCheckedChange={v => setDarTicked(v === true)}
          />
          {DAR_TICK_TEXT}
        </label>
      )}
      {noPostsForDar && (
        <p className="text-xs text-rose-700">{darOn ? DAR_ON_NO_POSTS_TEXT : ENABLE_DAR_NO_POSTS_TEXT}</p>
      )}

      {actionError && (
        <p className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">{actionError}</p>
      )}

      {rejecting && (
        <div className="space-y-2 rounded-md border border-rose-200 bg-white p-2">
          <Textarea
            value={rejectReason}
            onChange={e => setRejectReason(e.target.value)}
            rows={2}
            placeholder="Reason for rejection…"
            className={TAP_MD}
          />
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" className={TAP_MD} disabled={busy !== null} onClick={() => { setRejecting(false); setRejectReason(''); setActionError(null) }}>
              Cancel
            </Button>
            <Button
              type="button" size="sm" variant="destructive" className={TAP_MD}
              disabled={busy !== null || rejectReason.trim() === ''}
              onClick={handleReject}
            >
              {busy === 'reject' ? 'Rejecting…' : 'Confirm reject'}
            </Button>
          </div>
        </div>
      )}

      {!rejecting && (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" className={TAP_MD} disabled={!canApprove || busy !== null} onClick={handleApprove}>
            {busy === 'approve' ? 'Approving…' : 'Approve'}
          </Button>
          <Button
            type="button" size="sm" variant="outline" className={TAP_MD}
            disabled={!canEdit || busy !== null}
            onClick={() => setRejecting(true)}
          >
            Reject
          </Button>
          {!canEdit && (
            <span className="text-xs text-zinc-500">Your admin classification has read-only access here.</span>
          )}
          {noChanges && (
            <span className="text-xs text-muted-foreground">No post changes, so there is nothing to approve. Reject it with a note instead.</span>
          )}
        </div>
      )}
    </section>
  )
}
