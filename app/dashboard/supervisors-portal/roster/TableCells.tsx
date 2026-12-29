'use client'

import Link from 'next/link'
import { useState, useTransition } from 'react'
import { setGuardRemarks } from './actions'
import type { GuardRow } from './types'
import {
  formatStatus,
  formatEffectiveStatus,
  THIRD_DAY_UPDATE_STATUSES,
} from './constants'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import GuardThumbnail from '@/components/admin/queue-page/GuardThumbnail'
import { PhoneNumber } from '@/components/PhoneNumber'
import { TAP_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'
import { diffDaysPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export function PositionCell({ g, compact = false }: { g: GuardRow; compact?: boolean }) {
  const size = compact ? 'px-1.5 text-[11px] leading-4' : 'px-2 py-0.5 text-xs'
  if (g.roleLabel) {
    return <span className={`inline-block rounded bg-purple-100 text-purple-800 font-medium whitespace-nowrap ${size}`}>{g.roleLabel}</span>
  }
  return <span className={`inline-block rounded bg-gray-100 text-gray-600 font-medium whitespace-nowrap ${size}`}>Guard</span>
}

// Compact PHT formatters for the Remarks "last edited" caption + tooltip.
// Both pin timeZone: 'Asia/Manila' so the text matches server↔client (hydration
// rule) regardless of the runtime's own zone.
function fmtEditedShort(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })
}

export function RemarksCell({ g, fullWidth = false }: { g: GuardRow; fullWidth?: boolean }) {
  const [val, setVal] = useState(g.remarks ?? '')
  const [saving, start] = useTransition()
  function commit() {
    if (val === (g.remarks ?? '')) return
    const fd = new FormData()
    fd.set('guardId', g.id); fd.set('remarks', val)
    start(() => { setGuardRemarks(fd) })
  }
  const editedAt = g.remarksUpdatedAt
  // In a card the Remarks input sits in the value column of an aligned grid so
  // it should fill that column (`fullWidth`); in the desktop table it keeps the
  // fixed `sm:w-48` so the column doesn't blow out. The table also goes compact
  // from md up and drops the "edited" caption there (the date stays in the
  // tooltip), so the row stays short.
  return (
    <div className={`flex flex-col gap-0.5 w-full ${fullWidth ? '' : 'sm:w-48'}`}>
      <input
        type="text"
        value={val}
        onChange={(e) => setVal(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
        disabled={saving}
        placeholder="—"
        title={editedAt ? `Last edited: ${formatPhtDateTime(editedAt, 'medium')}` : undefined}
        className={`text-xs rounded border border-gray-300 px-2 py-1.5 bg-white w-full ${fullWidth ? TAP_ALWAYS : `md:h-7 md:py-0 ${TAP_MD}`}`}
      />
      {editedAt && (g.remarks ?? '') !== '' && (
        <span className={`text-[10px] text-gray-400 leading-none ${fullWidth ? '' : 'md:hidden'}`} title={`Last edited: ${formatPhtDateTime(editedAt, 'medium')}`}>
          edited {fmtEditedShort(editedAt)}
        </span>
      )}
    </div>
  )
}

export function ContactCell({ g, openContacts, compact = false }: {
  g: GuardRow
  openContacts: (g: GuardRow) => void
  /** Table rows: 28px from md up. */
  compact?: boolean
}) {
  const list = g.contactNumbers
  const first = list[0] ?? g.contactNumber ?? null
  if (!first) return <span className="block w-full">—</span>
  // Single number → tap-to-call link (this is a phone-first surface). Multiple
  // numbers keep the dropdown button, which opens a modal whose entries are
  // themselves `tel:` links (PhoneNumber).
  if (list.length <= 1) {
    // Tap-to-call via the shared PhoneNumber (compact: no copy button), for
    // parity with the GM cards. Wrap in a span that stops propagation so a tap
    // on the number doesn't also trigger the clickable row/card.
    return (
      <span className="block w-full" onClick={(e) => e.stopPropagation()}>
        <PhoneNumber value={first} compact />
      </span>
    )
  }
  return (
    <button
      type="button"
      onClick={() => openContacts(g)}
      title={`${list.length} contact numbers — click to view all`}
      className={`flex w-full items-center gap-1 text-left hover:underline ${compact ? `md:h-7 ${TAP_MD}` : TAP_ALWAYS}`}
    >
      <span>{first}</span>
      <span className="text-xs text-white bg-blue-600 rounded-full px-1.5 py-0.5 font-semibold">+{list.length - 1}</span>
      <span className="text-blue-600 text-xs">▾</span>
    </button>
  )
}

/**
 * Deep link into the 201 Files tab, scoped to the guard's detachment with the
 * guard highlighted and the right view pre-selected. Shared by the name-cell
 * chip below and the per-doc lines in the "Expired 201 Files" column / card
 * section (RosterSections) so the URL shape lives in exactly one place.
 */
export function doc201TabHref(
  g: Pick<GuardRow, 'id' | 'detachmentId'>,
  tab: 'expired' | 'expiring' | 'pending',
): string {
  return `/dashboard/supervisors-portal/expiring-files?det=${g.detachmentId}&guard=${g.id}&tab=${tab}`
}

/**
 * 201-file expiry chip (PR2): red "⚠ N expired" wins over amber
 * "N expiring"; nothing when clean. Links into the 201 Files tab scoped to
 * the guard's detachment with the guard highlighted.
 *
 * Rendered under the Status pill (RosterSections → StatusExtras), NOT in the
 * name cell: the Guard Name column is narrow, and a chip wedged between the
 * guard code and the name pushed the name onto a third line. Status is the
 * column that already stacks per-guard flags (borrowed-from, leave mismatch),
 * so the expiry chip joins them there.
 */
export function Doc201Chip({ g }: { g: GuardRow }) {
  const d = g.doc201
  if (!d || (d.expired === 0 && d.expiring === 0)) return null
  const expired = d.expired > 0
  const href = doc201TabHref(g, expired ? 'expired' : 'expiring')
  return (
    <Link
      href={href}
      onClick={(e) => e.stopPropagation()}
      title="201 file expiry — open the 201 Files tab"
      // tap-ok: chip sits inline next to the guard name in a dense cell —
      // growing the visible chip (or the row) to fit TAP_ALWAYS would crowd
      // the name / status pill beside it. Visual chip stays tiny; before-
      // pseudo expands the tap area to ~44px on every side (matches
      // Doc201SlotsPopover.tsx's after:-inset-3.5 trigger) without shifting
      // layout. No md: revert — this page never switches layout.
      className={`relative inline-flex items-center rounded-full px-1.5 py-px text-[10px] font-semibold whitespace-nowrap touch-manipulation before:absolute before:content-[''] before:-inset-3.5 ${
        expired ? 'bg-red-100 text-red-700 hover:bg-red-200' : 'bg-amber-100 text-amber-700 hover:bg-amber-200'
      }`}
    >
      {expired ? `⚠ ${d.expired} expired` : `${d.expiring} expiring`}
    </Link>
  )
}

/** `compact` = table rows: 32px avatar beside two tight lines (36px in all), a long name truncated with
 *  the full text in its tooltip, and the profile link 44px only below md. */
export function NameLink({ g, isAdmin, compact = false }: { g: GuardRow; isAdmin: boolean; compact?: boolean }) {
  const code = g.guardCode
  const name = compact ? <span className="truncate">{g.fullName}</span> : g.fullName
  return (
    <span className={`flex w-full gap-2 ${compact ? 'items-center' : 'items-start'}`}>
      <GuardThumbnail id={g.id} fullName={g.fullName} size={32} className={`flex-shrink-0 ${compact ? '' : 'mt-0.5'}`} />
      <span className={`flex flex-col leading-tight min-w-0 ${compact ? '' : 'gap-0.5'}`}>
        <span className="flex items-center gap-1.5 flex-wrap">
          {code && <span className="text-[11px] text-gray-500 font-mono tracking-tight">{code}</span>}
          {code && <span className="text-[11px] text-gray-400">·</span>}
          <PositionCell g={g} compact={compact} />
        </span>
        {isAdmin ? (
          <Link
            href={`/dashboard/admin/human-resources/employees/${g.id}`}
            className={`inline-flex min-w-0 items-center text-blue-700 hover:underline font-medium ${compact ? TAP_MD : TAP_ALWAYS}`}
            title={compact ? `${g.fullName} — open full guard profile` : 'Open full guard profile'}
          >
            {name}
          </Link>
        ) : (
          <span className={`text-gray-900 font-medium ${compact ? 'truncate' : ''}`} title={compact ? g.fullName : undefined}>{g.fullName}</span>
        )}
      </span>
    </span>
  )
}

export function StatusBadge({
  status,
  sourceMovementType,
  size = 'sm',
  onClick,
  flagged = false,
  noticeSequence,
}: {
  status: string
  /** When provided alongside an `awol_unverified` status, renders the pill
   *  as "AWOL Unverified – From Sick Leave" etc. so the supervisor can see
   *  which leave the guard never returned from. Ignored for other statuses. */
  sourceMovementType?: string | null
  size?: 'sm' | 'md'
  onClick?: () => void
  /** R10: when true, renders a red ⚑ pill next to the status (sibling, not
   *  inside the onClick button) for guards with an open flagged movement. */
  flagged?: boolean
  /** AWOL notice sequence (1–4) to show "(Nth)" suffix on the awol_notice_sent pill. */
  noticeSequence?: number | null
}) {
  // Full-width so all roster status pills line up at the same width regardless
  // of label length. The Status column is now truly fixed-width (table-fixed),
  // so every long label — not just the derived "AWOL Unverified – From X" —
  // must soft-wrap inside the pill instead of overflowing into Guard Name.
  const label = formatEffectiveStatus(status, sourceMovementType)
  const wrap = true
  return (
    <EmployeeStatusPill
      status={status}
      label={label}
      size={size}
      block
      wrap={wrap}
      flagged={flagged}
      onClick={onClick}
      title={onClick ? 'File a new guard movement' : undefined}
      noticeSequence={noticeSequence ?? undefined}
    />
  )
}

// `today` is the server's PHT calendar date — never the device clock/zone, or
// a skewed phone can disagree with the server HTML and fail hydration.
export function DaysDueCell({ g, today }: { g: GuardRow; today: string }) {
  if (!THIRD_DAY_UPDATE_STATUSES.has(g.status)) return <span className="text-gray-400">—</span>
  const baseIso = g.latest3rdDayDate ?? g.leaveStart ?? g.startDate
  if (!baseIso) return <span className="text-gray-400">—</span>
  const daysSince = diffDaysPHT(baseIso, today)
  const daysDue = 3 - daysSince
  if (daysDue > 0) return <span className="text-gray-700">Due in {daysDue}d</span>
  if (daysDue === 0) return <span className="text-amber-700 font-semibold">Due today</span>
  return <span className="text-red-700 font-semibold">Overdue by {-daysDue}d</span>
}
