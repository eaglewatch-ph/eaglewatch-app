// components/admin/profile/ProfileHeaderCard.tsx
//
// Unified, compact employee-profile header. Replaces the old StatusBanner +
// inline header card. One <h1> (name), one semantic StatusPill (clickable
// to file a guard movement), guard code over the name, detachment under it,
// full address, and an employment line (Hired + Prev hiring grouped left,
// Last movement as the right column). See
// docs/superpowers/specs/2026-06-02-employee-profile-header-design.md.

'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { Building2, Phone, MapPin, AlertTriangle, MoreVertical, Pencil, FileText, Briefcase } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { createClient } from '@/lib/supabase/client'
import { STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'
import type { MedicalDocStatus } from '@/lib/employee-profile/profile-facts-types'
import StatusPill from '@/components/admin/queue-page/StatusPill'
import GuardThumbnail from '@/components/admin/queue-page/GuardThumbnail'
import { MovementSwatch } from '@/lib/movement-swatch'
import { useQuickFile } from '@/components/quick-file/use-quick-file'
import { availableMovementTypes } from '@/lib/quick-file/available-types'
import type { ModalGuard } from '@/lib/movements/modal-guard'
import { statusTone } from '@/lib/employee-profile/status-tone'
import type { PrevCode } from '@/lib/employee-profile/prev-codes'
import { buildServerTabHref, TAB_SCOPED_PARAMS } from '@/lib/employee-profile/server-tab-href'
import { useUrlParams } from '@/lib/use-url-params'
import { OUTSIDE_YEARS_DISPLAY_MIN, exitReasonLabel } from '@/lib/experience/constants'
import ArrivalChip from '@/components/arrival-soundoff/ArrivalChip'
import type { ArrivalOverlay } from '@/lib/deployment-soundoff/overlay'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import type { LastEdit } from '@/lib/employees/edit-history-pure'
import LastEditedLine from '@/components/admin/profile/LastEditedLine'
import { HeadSaChip } from '@/components/sa-home/HeadSaChip'

type Props = {
  id: string
  fullName: string
  guardCode: string | null
  prevCodes: PrevCode[]
  status: string
  noticeSequence?: number | null
  /** True when the guard's latest AWOL letter came back undelivered. Renders
   *  a small amber "letter returned" marker under the status pill. */
  letterReturned?: boolean
  /** True when this guard is back in play after a prior stint that ended in
   *  permanent AWOL (PR12, derived). Renders an amber marker under the
   *  status pill. */
  rehiredAfterAwol?: boolean
  /** Deep link for the marker — discipline case when linked, else the
   *  profile AWOL tab. */
  rehireChipHref?: string | null
  /** Set when the current stint began within 6 months of the previous
   *  terminal exit (the Experience page's "boomerang" definition —
   *  lib/experience/boomerang.ts:boomerangStint). Renders an emerald marker
   *  under the status pill, linking to the Employment tab's episode timeline.
   *  Co-exists with `rehiredAfterAwol` — that one says HOW the prior stint
   *  ended, this one says how FAST the guard came back. */
  boomerangReturn?: { exitDate: string; returnDate: string; reason: string } | null
  photoUrl: string | null
  position: string | null
  detachmentId: string | null
  detachmentName: string
  startDate: string | null
  contactNumber: string | null
  fullAddress: string
  lastAction: { kind: 'movement' | 'request'; label: string; at: string } | null
  /** "Last edited by" line (#2746), read from the same first page as the Edit history list. null = not shown. */
  lastEdit?: LastEdit | null
  disciplineCases12mo: number
  arrivalOverlay?: ArrivalOverlay | null
  /** Latest live Assignment Order movement id — when set, the detachment line
   *  shows a "Print AO" shortcut to the formal order document. Null when the
   *  guard has no live AO on record. */
  currentAoMovementId?: string | null
  /** The guard's UIR AI coaching card (3d U1) — when set, a "UIR AI coaching →" shortcut sits beside Print AO.
   *  The server page sets it only for a guard and an eligible viewer; null/omitted hides it. */
  coachingHref?: string | null
  /** The SA's Critical Incident AI coaching page (3d-2) — when set, a "CI AI coaching →" shortcut sits where the guard's
   *  UIR link would. The server page sets it only for an SA and an eligible viewer; null/omitted hides it. */
  ciCoachingHref?: string | null
  /** Interval-merged experience for the header chip: "6.3 yrs · +2.1 outside".
   *  Null/omitted = hidden (unknown band or non-guard). Links to the
   *  Previous Employment card on the Employment tab. */
  experience?: { ewYears: number; outsideYears: number } | null
  /** APE + Chest-PA verdict (see lib/employee-profile/profile-facts-types.ts).
   *  Only the `expired` / `expiring` states render a chip — `ok` and `none` are
   *  not news, and the Guard Profiling row already states them in full. Links
   *  to the Documents & Expiries tab. */
  medical?: MedicalDocStatus | null
  /** Travel grade letter + href to the Travel grades tab. Omit to render nothing. */
  travelGrade?: { grade: string; href: string; title: string } | null
  /** Clients this employee is head SA of (plain data from the profile page). Omit / [] = no chip. */
  headClientNames?: string[]
  /** The grant exists but has no effect (not an SA / permanently out) — chip renders greyed. */
  headInactive?: boolean
  /** True when the viewer can edit the Deployment section. The status pill opens the movement form (adminSubmitMovement →
   *  requireSectionEdit('deployment')), so without it the pill renders static instead of offering a form the server refuses.
   *  Defaults to false so a caller that forgets it never offers the dead-end form. */
  canFileMovement?: boolean
  // Server-computed (the profile page) — never derive from Date.now() here,
  // or the server HTML and the device clock can disagree and fail hydration.
  nowMs: number
}

function statusLabel(status: string): string {
  return STATUS_LABELS[status as EmployeeStatus] ?? status.replace(/_/g, ' ')
}

// Date-only render anchored at noon UTC → same calendar day in PHT or UTC
// (no hydration #418). "Mar 1, 2021".
function fmtDate(d: string | null | undefined): string {
  if (!d) return '—'
  return new Date(d.slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric', timeZone: 'Asia/Manila',
  })
}

// Tenure from start_date, anchored at noon UTC for PHT stability. "5y 3m".
function tenureFrom(start: string | null, nowMs: number): string | null {
  if (!start) return null
  const s = new Date(start.slice(0, 10) + 'T12:00:00Z')
  const now = new Date(nowMs)
  let months = (now.getUTCFullYear() - s.getUTCFullYear()) * 12 + (now.getUTCMonth() - s.getUTCMonth())
  if (now.getUTCDate() < s.getUTCDate()) months -= 1
  if (months < 0) months = 0
  const y = Math.floor(months / 12)
  const m = months % 12
  return y > 0 ? `${y}y ${m}m` : `${m}m`
}

// Clickable status pill: opens a movement-type picker, then delegates to
// useQuickFile() which drives the unified QuickFileModal. Trigger restyled
// from the roster StatusBadge to the semantic StatusPill.
const NOTICE_ORDINAL = ['', '1st', '2nd', '3rd', '4th'] as const

function ClickableStatus({ guard, status, noticeSequence, canFileMovement }: { guard: ModalGuard; status: string; noticeSequence?: number | null; canFileMovement: boolean }) {
  const [open, setOpen] = useState(false)
  const [detachments, setDetachments] = useState<{ id: string; name: string }[] | null>(null)
  const quickFile = useQuickFile()

  // Lazily load the detachment options on first popover open — not on mount —
  // so a profile view that never files a movement doesn't pay for a ~630-row
  // fetch. The fill self-cancels (detachments !== null) after the first open.
  useEffect(() => {
    if (!open || detachments !== null) return
    let cancelled = false
    ;(async () => {
      const supabase = createClient()
      const { data } = await (supabase as any)
        .from('detachments').select('id, name').neq('status', 'terminated').order('name')
      if (!cancelled) setDetachments((data ?? []) as { id: string; name: string }[])
    })()
    return () => { cancelled = true }
  }, [open, detachments])

  const tone = statusTone(status)
  const baseLabel = statusLabel(status)
  const label =
    status === 'awol_notice_sent' && noticeSequence && noticeSequence >= 1 && noticeSequence <= 4
      ? `${baseLabel} (${NOTICE_ORDINAL[noticeSequence]})`
      : baseLabel

  // A Deployment viewer gets the plain pill: the picker would open a movement form the server refuses.
  if (!canFileMovement) return <StatusPill tone={tone} label={label} size="md" />

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={`${label} — file a guard movement`}
            className={cn('rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 [touch-action:manipulation]', TAP_MD)}
            title="Click to file a guard movement"
          >
            <StatusPill tone={tone} label={label} size="md">
              <span aria-hidden="true" className="text-[10px]">▾</span>
            </StatusPill>
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-64 p-0">
          <div className="px-3 py-2 border-b border-gray-100">
            <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">File guard movement</p>
            <p className="text-xs text-gray-400 mt-0.5">Pick a movement type to open the form.</p>
          </div>
          <ul className="py-1">
            {availableMovementTypes('admin').map((t) => (
              <li key={t.value}>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false)
                    quickFile.open({
                      kind: 'movement', audience: 'admin', scope: { mode: 'admin' },
                      guard,
                      prefillType: t.value,
                      detachments: detachments ?? (guard.detachment_id ? [{ id: guard.detachment_id, name: '' }] : []),
                    })
                  }}
                  className={cn('w-full flex items-center gap-2 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 text-left', TAP_MD)}
                >
                  <MovementSwatch value={t.value} size="md" />
                  <span>{t.label}</span>
                </button>
              </li>
            ))}
          </ul>
        </PopoverContent>
      </Popover>
    </>
  )
}

export default function ProfileHeaderCard(props: Props) {
  const pathname = usePathname()
  const { readParams, hrefWith } = useUrlParams()
  const tenure = tenureFrom(props.startDate, props.nowMs)
  const disciplineHref = buildServerTabHref(pathname, readParams(), 'discipline-information')
  // Experience chip target. 'Employment' is a pure client-state tab (not a
  // ServerTabSlug), so build the href by hand — preserving the other query
  // params but stripping tab-scoped ones, matching the buildServerTabHref /
  // tab-switch idiom (see EmployeeProfile's tab click handler).
  const employmentHref = hrefWith((sp) => {
    for (const k of TAB_SCOPED_PARAMS) sp.delete(k)
    sp.set('tab', 'Employment')
  })
  const experienceHref = `${employmentHref}#previous-employment`

  return (
    <div className="bg-white rounded-lg border border-gray-200 px-3 py-2.5 mb-4">
      {/* Stacks on a phone. Side-by-side, the right rail's widest child (the
          arrival-overlay sentence) sets a max-content width it can never give
          back, so the identity column — the only shrinkable one — collapses to
          ~1ch and the name wraps one letter per line. */}
      <div className="flex flex-col gap-2 sm:flex-row sm:justify-between sm:gap-3">
        {/* Left: photo + identity/detail stack */}
        <div className="flex items-start gap-3 min-w-0">
          <GuardThumbnail id={props.id} fullName={props.fullName} photoUrl={props.photoUrl} size={48} className="flex-none" />
          <div className="min-w-0">
            {/* guard code over name (code only, no label) */}
            <div className="font-mono text-xs sm:text-sm font-bold text-gray-500 tabular-nums" translate="no">
              {props.guardCode ?? '—'}
            </div>
            {/* name + discipline chip */}
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-base sm:text-lg font-bold text-gray-900 text-pretty break-words min-w-0">
                {props.fullName || '—'}
              </h1>
              <HeadSaChip clientNames={props.headClientNames ?? []} inactive={props.headInactive} />
              {props.disciplineCases12mo > 0 && (
                <Link
                  href={disciplineHref}
                  aria-label={`${props.disciplineCases12mo} discipline cases in the past 12 months — view`}
                  className={cn('inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-xs font-bold text-amber-700 hover:bg-amber-100 [touch-action:manipulation]', TAP_MD)}
                  title="View Discipline Information"
                >
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  <span className="tabular-nums">{props.disciplineCases12mo}</span>
                </Link>
              )}
              {props.experience && (
                <Link
                  href={experienceHref}
                  aria-label={`${props.experience.ewYears.toFixed(1)} years Eagle Watch experience${props.experience.outsideYears >= OUTSIDE_YEARS_DISPLAY_MIN ? ` plus ${props.experience.outsideYears.toFixed(1)} years outside` : ''} — view previous employment`}
                  title="Experience (Eagle Watch service, interval-merged). Click to view previous employment."
                  className={cn('inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-xs font-medium text-sky-700 hover:bg-sky-100 [touch-action:manipulation]', TAP_MD)}
                >
                  <Briefcase className="h-3 w-3" aria-hidden="true" />
                  <span className="tabular-nums">
                    {props.experience.ewYears.toFixed(1)} yrs
                    {props.experience.outsideYears >= OUTSIDE_YEARS_DISPLAY_MIN && ` · +${props.experience.outsideYears.toFixed(1)} outside`}
                  </span>
                </Link>
              )}
            </div>
            {/* detachment under the name + Print-AO cross-section shortcut */}
            <div className="mt-0.5 text-xs text-gray-600 flex items-center gap-1.5 flex-wrap">
              <span className="flex items-center gap-1 min-w-0">
                <Building2 className="h-3.5 w-3.5 flex-none text-gray-400" aria-hidden="true" />
                {props.detachmentId ? (
                  <Link
                    href={`/dashboard/admin/clients/detachments/${props.detachmentId}`}
                    className={cn('inline-flex items-center md:inline text-blue-600 hover:underline truncate', TAP_MD)}
                    translate="no"
                  >
                    {props.detachmentName || '—'}
                  </Link>
                ) : (
                  <span className="text-gray-400">—</span>
                )}
              </span>
              {props.currentAoMovementId && (
                <a
                  href={`/dashboard/admin/deployment/guard-movement/${props.currentAoMovementId}/print`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={cn('inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-700 hover:bg-blue-100 [touch-action:manipulation]', TAP_MD)}
                  title="View / print this guard's current Assignment Order"
                >
                  <FileText className="h-3 w-3 flex-none" aria-hidden="true" />
                  Print AO
                </a>
              )}
              {props.coachingHref && (
                <Link
                  href={props.coachingHref}
                  className={cn('inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-700 hover:bg-blue-100 [touch-action:manipulation]', TAP_MD)}
                  title="This guard's AI grammar coaching card on the UIR history page"
                >
                  UIR AI coaching →
                </Link>
              )}
              {props.ciCoachingHref && (
                <Link
                  href={props.ciCoachingHref}
                  className={cn('inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-700 hover:bg-blue-100 [touch-action:manipulation]', TAP_MD)}
                  title="This SA's AI grammar coaching page for Critical Incidents"
                >
                  CI AI coaching →{' '}<span className="sr-only">for {props.fullName}</span>
                </Link>
              )}
            </div>
            {/* contact + full address */}
            {(props.contactNumber || props.fullAddress) && (
              <div className="mt-1.5 text-xs text-gray-600 flex flex-wrap gap-x-4 gap-y-0.5">
                {props.contactNumber && (
                  <span className="flex items-center gap-1">
                    <Phone className="h-3.5 w-3.5 flex-none text-gray-400" aria-hidden="true" />
                    {props.contactNumber}
                  </span>
                )}
                {props.fullAddress && (
                  <span className="flex items-start gap-1">
                    <MapPin className="h-3.5 w-3.5 flex-none text-gray-400 mt-0.5" aria-hidden="true" />
                    <span className="break-words">{props.fullAddress}</span>
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right: status pill (top-most), optional borrowed indicator, then kebab */}
        <div className="flex flex-row flex-wrap items-center gap-2 min-w-0 sm:flex-col sm:flex-nowrap sm:items-end sm:min-w-0 sm:flex-none">
          <ClickableStatus
            guard={{
              id: props.id,
              full_name: props.fullName || '—',
              guard_code: props.guardCode ?? '',
              guard_position: props.position ?? '',
              detachment_id: props.detachmentId ?? '',
            }}
            status={props.status}
            noticeSequence={props.noticeSequence}
            canFileMovement={props.canFileMovement ?? false}
          />
          {props.letterReturned && (
            <span
              title="Latest AWOL letter was returned undelivered — needs a better mailing address"
              className="inline-flex items-center rounded-full bg-amber-100 text-amber-800 px-1.5 py-0.5 text-[11px] font-medium"
            >
              Letter returned
            </span>
          )}
          {props.travelGrade && (
            <Link
              href={props.travelGrade.href}
              title={props.travelGrade.title}
              className={cn('inline-flex items-center rounded-full bg-slate-100 text-slate-800 px-1.5 py-0.5 text-[11px] font-medium tabular-nums hover:bg-slate-200', TAP_MD)}
            >
              Travel {props.travelGrade.grade}
            </Link>
          )}
          {props.rehiredAfterAwol && (
            props.rehireChipHref ? (
              <Link
                href={props.rehireChipHref}
                title="Prior stint ended in permanent AWOL — open the case history"
                className={cn('inline-flex items-center rounded-full bg-amber-100 text-amber-800 px-1.5 py-0.5 text-[11px] font-medium hover:bg-amber-200', TAP_MD)}
              >
                Rehired after AWOL
              </Link>
            ) : (
              <span
                title="Prior stint ended in permanent AWOL"
                className="inline-flex items-center rounded-full bg-amber-100 text-amber-800 px-1.5 py-0.5 text-[11px] font-medium"
              >
                Rehired after AWOL
              </span>
            )
          )}
          {/* Boomerang marker — emerald, not amber: a fast return is context,
              not a warning (the AWOL-specific caution above stays amber and
              can render alongside this one). Links to the Employment tab's
              episode timeline, where both stints are visible. */}
          {props.boomerangReturn && (
            <Link
              href={employmentHref}
              title={`Returned ${fmtDate(props.boomerangReturn.returnDate)}, within 6 months of the ${exitReasonLabel(props.boomerangReturn.reason)} exit on ${fmtDate(props.boomerangReturn.exitDate)} — open employment history`}
              className={cn('inline-flex items-center rounded-full bg-emerald-100 text-emerald-800 px-1.5 py-0.5 text-[11px] font-medium hover:bg-emerald-200', TAP_MD)}
            >
              Returned ≤6 mo
            </Link>
          )}
          {/* Medical chip. 1,212 guards carry an expired APE or Chest PA, so
              this is header-level news — but only when it's actually lapsed or
              lapsing; a valid medical is not a marker. Same shape as the two
              amber markers above, red when already expired. */}
          {(props.medical?.state === 'expired' || props.medical?.state === 'expiring') && (
            <Link
              href={buildServerTabHref(pathname, readParams(), 'documents')}
              title={`${props.medical.summary} — open Documents & Expiries`}
              className={`inline-flex items-center rounded-full px-1.5 py-0.5 text-[11px] font-medium ${
                props.medical.state === 'expired'
                  ? 'bg-red-100 text-red-800 hover:bg-red-200'
                  : 'bg-amber-100 text-amber-800 hover:bg-amber-200'
              } ${TAP_MD}`}
            >
              {props.medical.state === 'expired' ? 'Medical expired' : 'Medical due'}
            </Link>
          )}
          <ArrivalChip overlay={props.arrivalOverlay} currentDetachmentId={props.detachmentId} />
          {props.arrivalOverlay && (
            <p className="w-full text-xs text-gray-500 mt-1 text-left sm:w-auto sm:text-right">
              {props.arrivalOverlay.state === 'overdue' ? 'Arrival overdue' : 'Awaiting sound-off'}
              {props.arrivalOverlay.detachmentName ? ` at ${props.arrivalOverlay.detachmentName}` : ''}
              {props.arrivalOverlay.shift ? ` · ${props.arrivalOverlay.shift}` : ''}
              {' · due '}
              <PhtDateTime value={new Date(props.arrivalOverlay.deadline)} preset="monthDay" />
            </p>
          )}
          {props.status === 'borrowed' && props.detachmentName && (
            <span className="inline-flex items-center rounded-full bg-sky-100 px-2.5 py-0.5 text-xs font-medium text-sky-800 whitespace-nowrap">
              On loan → {props.detachmentName}
            </span>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Profile actions"
                className={cn('p-1.5 rounded-full text-gray-500 hover:bg-gray-100 hover:text-gray-700 inline-flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400', TAP_ICON_MD)}
              >
                <MoreVertical className="w-4 h-4" aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              <DropdownMenuItem asChild>
                {/* tap-ok: DropdownMenuItem asChild — dropdown-menu.tsx merges its own flex items-center + TAP_MD onto this Link via Radix Slot (verified in components/ui/dropdown-menu.tsx) */}
                <Link href={`/dashboard/admin/human-resources/employees/${props.id}/edit`}>
                  <Pencil className="w-3.5 h-3.5 mr-2" aria-hidden="true" />
                  Edit Profile
                </Link>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* Employment line: Hired + Prev grouped left, Last movement right */}
      <div className="mt-2 pt-2 border-t border-gray-100 flex flex-wrap justify-between gap-x-4 gap-y-0.5 text-xs text-gray-500">
        <div className="flex flex-wrap gap-x-3 gap-y-0.5">
          {props.startDate && (
            <span>
              <span className="font-semibold text-gray-600">Hired</span>{' '}
              {fmtDate(props.startDate)}{tenure ? ` · ${tenure}` : ''}
            </span>
          )}
          {props.prevCodes.length > 0 && (
            <span title={props.prevCodes.map((p) => p.code).join(', ')}>
              <span className="font-semibold text-gray-600">Prev</span>{' '}
              {props.prevCodes
                .map((p) => `${p.code}${p.endDate ? ` (ended ${fmtDate(p.endDate)})` : ''}`)
                .join(', ')}
            </span>
          )}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-0.5">
          {props.lastAction && (
            <span className="whitespace-nowrap">
              <span className="font-semibold text-gray-600">
                {props.lastAction.kind === 'request' ? 'Last request' : 'Last movement'}
              </span>{' '}
              {props.lastAction.label} · {fmtDate(props.lastAction.at)}
            </span>
          )}
          <LastEditedLine lastEdit={props.lastEdit} />
        </div>
      </div>
    </div>
  )
}
