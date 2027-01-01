'use client'

import { useState, useTransition, useEffect, useRef } from 'react'
import Link from 'next/link'
import { useRouter, usePathname, useSearchParams } from 'next/navigation'
import type { EmployeeStatus } from '@/types/master-lists'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import EmployeeSearchBar from './EmployeeSearchBar'
import NonConformingTagsTable, { type TagRow } from '@/app/dashboard/admin/non-conforming-tags/NonConformingTagsTable'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { Panel } from '@/components/ui/panel'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import ResponsiveTable from '@/components/cards/responsive-table/ResponsiveTable'
import type { RTColumn } from '@/components/cards/responsive-table/mapping'
import { isOverdue } from '@/lib/non-conforming-tags'
import { formatTravelClaim } from '@/lib/accessibility/travel-capture'
// Type-only: the module is `server-only` (service-role reader) and `import type`
// is fully erased at compile time, so nothing server-side reaches this bundle.
import type { DisciplineSummaryCounts } from '@/lib/employee-profile/discipline-summary'
// Types + empty default only — the reader itself is server-only.
import { EMPTY_PROFILE_FACTS, type ProfileFacts, type Doc201FactRow } from '@/lib/employee-profile/profile-facts-types'
import { DOC201_GRID_FULL_LABELS } from '@/lib/doc201/expiry'
import { RENEWAL_AGING_THRESHOLD_DAYS } from '@/lib/doc201/renewal'
import RenewalSubmitDialog, { type RenewalTarget } from '@/components/doc201/RenewalSubmitDialog'
import { submitProfileDoc201Renewal, loadProfileRenewalAddress } from './doc201-renewal-actions'
import type { LicenseRecordFact } from './license-record'
import SupervisorProfileTab, { type SupervisorProfile, type AssignedSite, type TrainingEntry, type ComplianceStats } from './SupervisorProfileTab'
import ActionShortcutBar from '@/components/admin/profile/ActionShortcutBar'
import ProfileHeaderCard from '@/components/admin/profile/ProfileHeaderCard'
import type { LastEdit } from '@/lib/employees/edit-history-pure'
import LicenceOffDutyBanner from '@/components/doc201/LicenceOffDutyBanner'
import { resolvePrevCodeEndDates } from '@/lib/employee-profile/prev-codes'
import {
  AlertTriangle, Clock, Flag, ClipboardList, ExternalLink, FilePlus, GraduationCap, MapPin, Target, UserCog,
} from 'lucide-react'
import { buildServerTabHref, TAB_SCOPED_PARAMS, type ServerTabSlug } from '@/lib/employee-profile/server-tab-href'
import { useUrlParams } from '@/lib/use-url-params'
import { useDrawerFocus } from '@/lib/hooks/use-drawer-focus'
import type { HeadChipInfo } from '@/lib/sa-scope/head-chips'
import FileRequestShortcut from '@/components/guard-requests/FileRequestShortcut'
import EmploymentHistoryTimeline from '@/components/admin/profile/EmploymentHistoryTimeline'
import PriorEmploymentCard from '@/components/admin/profile/PriorEmploymentCard'
import ServiceAwardsCard from '@/components/admin/profile/ServiceAwardsCard'
import type { PriorEmploymentRow } from '@/lib/experience/prior'
import type { ServiceAwardRow } from '@/lib/experience/types'
import type { EpisodeWithContext } from '@/lib/episodes/types'
import type { UserRole } from '@/types/auth'
import { getRoleLabel, getRoleColor, isAdminRole, withPreservedRbacRoles, computeRolesForEmployeeType } from '@/lib/roles'
import { reclassifyDirectionLabel } from '@/lib/employees/reclassify-pure'
import ChangeRoleDialog from './ChangeRoleDialog'

const ROLE_CHANGE_TYPES = new Set(['guard', 'supervisor', 'sa'])
import InviteToTrainingDialog from './InviteToTrainingDialog'
import ClaimedAccountLink from './ClaimedAccountLink'
import TurnLoginOnButton from './TurnLoginOnButton'
import type { ArrivalOverlay } from '@/lib/deployment-soundoff/overlay'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { PhoneNumber } from '@/components/PhoneNumber'
import type { EmployeeRecertSummary } from '@/lib/training/recert-summary'
import type { GuardCertificationRow } from '@/types/training'
import { describeEnrollmentGap } from '@/lib/training/enrollment-gap'
import { CertificateLink } from '@/components/training/CertificateLink'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { EditHistoryServedContext } from './EmployeeEditHistory'
import { TABS, SERVER_TABS, SERVER_TAB_SLUG, normalizeTabParam } from './profile-tabs'

/** An auth account that can log in as this employee (employees.user_id /
 *  linked_user_ids → profiles). Plain data — safe across the RSC boundary. */
export type LinkedAccount = {
  id: string
  email: string
  status: string
  roles: UserRole[]
  /** True for the primary slot (employees.user_id); false for alias accounts. */
  isPrimary: boolean
  /** Manage Users section this account lives in, for the deep-link target. */
  anchor: 'admin-accounts' | 'linked-accounts'
}

/** A profile that self-reported this employee's guard code at sign-up but is
 *  not linked to any employee yet — a one-click Link candidate. */
export type ClaimCandidate = {
  profileId: string
  email: string
  status: string
  guardCode: string
  /** The profile's profile_form_submitted_at as this page read it. */
  submittedAt: string | null
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type Emp = Record<string, any>

const SUPERVISOR_ONLY_TABS = new Set(['Supervisor Profile'])

function tabLabel(tab: string, employeeType: string | null | undefined): string {
  if (tab === 'Supervisor Profile') {
    if (employeeType === 'sa')    return 'SA Profile'
    if (employeeType === 'guard') return 'Guard Details'
  }
  return tab
}

// Date-only, PHT, hydration-safe (explicit timeZone). NOT new Date(d+'T12:00:00Z')
// — that yields "Invalid Date" on a full timestamp (PR1 gotcha).
function fmtCertDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', {
    year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Manila',
  })
}

function StatusBadge({ status, noticeSequence }: { status: string; noticeSequence?: number | null }) {
  return <EmployeeStatusPill status={status} size="md" noticeSequence={noticeSequence ?? undefined} />
}


function SectionCard({ title, children, onEdit, action, badge, titleHref }: { title: string; children: React.ReactNode; onEdit?: () => void; action?: React.ReactNode; badge?: React.ReactNode; titleHref?: string }) {
  const editButton = onEdit && (
    <button type="button" onClick={onEdit} aria-label={`Edit ${title}`} className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center text-xs text-muted-foreground hover:text-foreground')}>
      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
      </svg>
    </button>
  )
  return (
    <Panel
      titleAs="h3"
      title={
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {titleHref ? (
            <Link href={titleHref} className={cn(TAP_MD, 'inline-flex items-center min-w-0 break-words hover:text-link hover:underline')}>
              {title}
            </Link>
          ) : (
            title
          )}
          {badge}
        </span>
      }
      actions={(action || editButton) ? <>{action}{editButton}</> : undefined}
    >
      {children}
    </Panel>
  )
}

// Open / overdue count next to the card title, so the header answers "does this
// guard have anything outstanding" without expanding or scanning the rows.
function NonConformingTagsBadge({ tags, now }: { tags: TagRow[]; now: Date }) {
  const open = tags.filter((t) => !t.resolved_at)
  if (open.length === 0) return null
  const overdue = open.filter((t) => isOverdue(t, now)).length
  return (
    <StatusChip tone={overdue > 0 ? 'danger' : 'warning'} className="whitespace-nowrap">
      {open.length} open{overdue > 0 && ` · ${overdue} overdue`}
    </StatusChip>
  )
}

// Total records on file. Deliberately not colour-coded by severity — a count
// isn't a verdict, and an old resolved offence shouldn't paint the card red.
function DisciplineSummaryBadge({ counts }: { counts: DisciplineSummaryCounts }) {
  const total =
    counts.offenses + counts.warnings + counts.disciplinaryRecords + counts.iasCases + counts.memorandums
  if (total === 0) return null
  return (
    <StatusChip tone="neutral" className="whitespace-nowrap">{total} on file</StatusChip>
  )
}

// `href` turns the row into a drill-through to the tab / dashboard that owns
// the number — the whole row is the hit target, not just the value.
function InfoRow({ label, value, href }: { label: string; value: React.ReactNode; href?: string }) {
  const body = (
    <>
      <span className="text-muted-foreground group-hover:text-foreground">{label}</span>
      <span className="min-w-0 break-words text-foreground font-medium text-right">{value ?? '—'}</span>
    </>
  )
  if (href) {
    return (
      <Link href={href} className={cn(TAP_MD, 'group -mx-2 flex justify-between gap-3 rounded px-2 py-1.5 text-sm hover:bg-muted')}>
        {body}
      </Link>
    )
  }
  return <div className="flex justify-between gap-3 py-1.5 text-sm">{body}</div>
}

// A small table on the profile: a table from `md`, EWDS list cards on phones. `rows` is never empty here: callers show their own
// EmptyState first, so a card without data never draws column headers over nothing.
function ProfileTable<TRow>({ columns, rows, rowKey }: { columns: RTColumn<TRow>[]; rows: TRow[]; rowKey: (row: TRow) => string }) {
  // ResponsiveTable's thead is uppercase; profile headers are sentence case (owner 2026-11-29), so every column opts out through thClassName.
  const sentenceCase = columns.map((c) => ({ ...c, thClassName: cn('normal-case tracking-normal', c.thClassName) }))
  return <ResponsiveTable columns={sentenceCase} rows={rows} rowKey={rowKey} cardVariant="list" stickyHeader={false} />
}

// A tab section whose data has no source in the app yet (no table behind it): visible, but it says so instead of "No records".
function NotRecordedYet({ what }: { what: string }) {
  return <EmptyState kind="nothing-yet" message={`${what} are not recorded in the app yet. Coming soon.`} />
}

// `todayISO` is server-computed (todayPHT()) and threaded down — reading
// Date.now()/new Date() here would let the server HTML and the device clock
// disagree and fail hydration (#418). Anchored to noon UTC (like
// lib/tenure.ts:tenureMonths) so the month boundary is stable regardless of
// host timezone.
function yearsOfService(startDate: string | null, todayISO: string): string {
  if (!startDate) return '—'
  const start = new Date(startDate)
  const now = new Date(`${todayISO}T12:00:00Z`)
  const years = now.getUTCFullYear() - start.getUTCFullYear()
  const months = now.getUTCMonth() - start.getUTCMonth()
  const totalMonths = years * 12 + months
  const y = Math.floor(totalMonths / 12)
  const m = totalMonths % 12
  return `${y} years, ${m} months`
}

function formatDate(d: string | null): string {
  if (!d) return '—'
  return new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'Asia/Manila' })
}

// Address as stored, or an explicit empty state.
//
// This briefly carried a "· no barangay" marker flagging empty structured parts,
// on the theory that an incomplete address can't be geocoded for the Placement
// Finder. A prod smoke killed it: `employees.street` is a free-text dump that
// usually holds the WHOLE address, while the structured `barangay` column is
// 161/11,211. So the marker fired on addresses that visibly contain a barangay —
// "…, Barangay 188, City of Caloocan, Metro Manila · no barangay" — which reads
// as a bug in the page rather than a gap in the record, and there's no reliable
// way to tell a genuinely-thin address from a fully-populated `street`.
//
// Flagging the structured columns is the same mistake as flagging `province`:
// not actionable. The empty state below is the part that was actually true.
function AddressValue({ emp }: { emp: Emp }) {
  const text = [emp.street, emp.barangay, emp.city, emp.province].filter(Boolean).join(', ')
  if (!text) return <span className="text-muted-foreground">No address on file</span>
  return <>{text}</>
}

/**
 * A stored travel-time claim, read as a duration. The column holds what was
 * typed — `"90 mins"` from the picker, `"0.6"` or `"1:30"` from years of free
 * text — so the parsed duration leads and the raw text is echoed only when it
 * reads differently. Unreadable text shows verbatim rather than as an em dash.
 */
function TravelTimeValue({ raw }: { raw: string | null }) {
  const { display, original } = formatTravelClaim(raw)
  if (!display) return <>—</>
  return (
    <>
      <span className="tabular-nums">{display}</span>
      {original && (
        <span className="ml-1.5 text-xs font-normal text-muted-foreground">({original})</span>
      )}
    </>
  )
}

// `todayISO` server-computed — see yearsOfService above.
function age(birthDate: string | null, todayISO: string): string {
  if (!birthDate) return '—'
  const birth = new Date(birthDate)
  const now = new Date(`${todayISO}T12:00:00Z`)
  let a = now.getUTCFullYear() - birth.getUTCFullYear()
  if (now.getUTCMonth() < birth.getUTCMonth() || (now.getUTCMonth() === birth.getUTCMonth() && now.getUTCDate() < birth.getUTCDate())) a--
  return String(a)
}

// ─── TABS ───────────────────────────────────────────────

type LastReport = { id: string; submitted_at: string; had_changes: boolean } | null

// Explicit locale (matches formatDate's 'en-US' below) — `undefined` resolves
// to the runtime's locale, which differs between the server and the device
// and can fail hydration (#418).
function formatLastUpdate(iso: string): string {
  const d = new Date(iso)
  const date = d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Asia/Manila' })
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' })
  return `${date} ${time}`
}

function LastProfileUpdateCard({ empId, lastReport }: { empId: string; lastReport: LastReport }) {
  const href = `/dashboard/admin/human-resources/employees/${empId}/accessibility`
  return (
    <SectionCard title="Last Profile Update">
      {lastReport ? (
        <Link href={href} className={cn(TAP_MD, 'block hover:underline')}>
          <p className="text-sm text-foreground">
            Last Updated — <span className="font-medium text-foreground">{formatLastUpdate(lastReport.submitted_at)}</span>{' '}
            <span className={`text-xs font-medium ${lastReport.had_changes ? 'text-info-fg' : 'text-muted-foreground'}`}>
              ({lastReport.had_changes ? 'Confirmed Changes' : 'No Changes'})
            </span>
          </p>
          <p className="text-xs text-link mt-1">View Accessibility Report history →</p>
        </Link>
      ) : (
        <Link href={href} className={cn(TAP_MD, 'block hover:underline')}>
          <p className="text-sm text-muted-foreground">No Accessibility Reports submitted yet.</p>
          <p className="text-xs text-link mt-1">View history →</p>
        </Link>
      )}
    </SectionCard>
  )
}

const PROFILE_STATUS_TONE: Record<string, { label: string; tone: StatusTone }> = {
  active:   { label: 'Active',      tone: 'success' },
  pending:  { label: 'Pending',     tone: 'warning' },
  inactive: { label: 'Deactivated', tone: 'danger' },
}

function ProfileStatusPill({ status }: { status: string }) {
  const s = PROFILE_STATUS_TONE[status] ?? { label: status.replace(/_/g, ' '), tone: 'neutral' as const }
  return <StatusChip tone={s.tone}>{s.label}</StatusChip>
}

// Per invariant #18 mergeAdminRoles() still adds the legacy 'admin' bit under every
// super_admin / department_manager (RLS keys on it until the RLS admin-tier batches;
// app checks follow the tier via isAdminRole). Drop the bare 'admin' chip when a higher RBAC role is
// present so the card reads "Super Admin · Guard", not the noisier
// "Admin · Super Admin · Guard".
function displayRoles(roles: UserRole[]): UserRole[] {
  const hasHigherRbac = roles.includes('super_admin') || roles.includes('department_manager')
  // admin-literal-ok: hides the injected admin role bit from the shown chips (owner ruling 2026-10-08, group F)
  return roles.filter((r) => !(r === 'admin' && hasHigherRbac))
}

// Reverse of the Manage Users → employee-profile deep link: the auth
// account(s) that can sign in as this employee, with a jump back to the
// Manage Users section each one lives in.
function LinkedAccountsCard({
  employeeId,
  employeeStatus,
  employeeType,
  accounts,
  claimCandidates = [],
  canEditHr = false,
  isSuperAdmin = false,
}: {
  employeeId: string
  employeeStatus: string | null
  employeeType: string
  accounts: LinkedAccount[]
  claimCandidates?: ClaimCandidate[]
  /** The viewer may edit Human Resources: needed to turn a login back on. */
  canEditHr?: boolean
  /** The viewer is a super admin: the link toast then offers Grant admin access for a head-office link. */
  isSuperAdmin?: boolean
}) {
  // Back = no longer terminal. A login still off then stayed off at rehire, or was replaced by a newer one (#603); an admin can turn it on.
  const isBack = !!employeeStatus && !(EMPLOYEE_INACTIVE_STATUSES as readonly string[]).includes(employeeStatus)
  const rolesOnceOn = (a: LinkedAccount) =>
    displayRoles(withPreservedRbacRoles(a.roles, computeRolesForEmployeeType(employeeType))).map(getRoleLabel).join(', ') || 'none'
  return (
    <SectionCard title="Login Account(s)">
      {accounts.length === 0 ? (
        <div className="text-sm text-muted-foreground">
          <p>No login account is linked to this employee yet.</p>
          {claimCandidates.length === 0 && (
            <Link
              href="/dashboard/admin/users#unlinked-accounts"
              className={cn(TAP_MD, 'text-xs text-link hover:underline mt-1 inline-block')}
            >
              Link an account in Manage Users →
            </Link>
          )}
        </div>
      ) : (
        <ul className="divide-y divide-border -my-1">
          {accounts.map((a) => (
            <li key={a.id} className="py-2.5 first:pt-0 last:pb-0">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="min-w-0 break-words text-sm font-medium text-foreground">{a.email}</p>
                  <div className="flex flex-wrap items-center gap-1.5 mt-1">
                    <span className="text-xs font-semibold text-muted-foreground">
                      {a.isPrimary ? 'Primary' : 'Alias'}
                    </span>
                    <ProfileStatusPill status={a.status} />
                    {displayRoles(a.roles).map((r) => (
                      <span
                        key={r}
                        className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${getRoleColor(r)}`}
                      >
                        {getRoleLabel(r)}
                      </span>
                    ))}
                  </div>
                  {a.status === 'inactive' && !isBack && (
                    <p className="text-xs text-danger-fg mt-1">
                      Access deactivated (employee offboarded).
                    </p>
                  )}
                  {a.status === 'inactive' && isBack && (
                    <>
                      <p className="text-xs text-warning-fg mt-1">
                        This login is off. An admin can turn it on again.
                      </p>
                      {/* only a super admin may act on an admin-tier login */}
                      {canEditHr && (isSuperAdmin || !isAdminRole(a.roles)) && (
                        <TurnLoginOnButton
                          profileId={a.id}
                          employeeId={employeeId}
                          email={a.email}
                          seen={{ employeeStatus, employeeType, roles: a.roles }}
                          roleNames={rolesOnceOn(a)}
                        />
                      )}
                    </>
                  )}
                </div>
                <Link
                  href={`/dashboard/admin/users?tab=active#${a.anchor}/${a.id}`}
                  className={cn(TAP_MD, 'inline-flex items-center shrink-0 text-xs text-link hover:underline whitespace-nowrap')}
                >
                  Manage →
                </Link>
              </div>
            </li>
          ))}
        </ul>
      )}

      {/* Claimed-but-unlinked: a sign-up that self-reported this guard code but
          was never linked. One-click Link, right here. */}
      {claimCandidates.length > 0 && (
        <div className="mt-3 rounded-md border border-warning-border bg-warning-surface px-3 py-2">
          <p className="text-xs font-semibold text-warning-fg">
            Claimed — not yet linked
          </p>
          <p className="text-xs text-warning-fg mb-1.5">
            Signed up with this guard code. Verify it&apos;s the right person before linking.
          </p>
          <ul className="space-y-1.5">
            {claimCandidates.map((c) => (
              <li key={c.profileId} className="flex items-center justify-between gap-2">
                <span className="min-w-0 break-words text-xs text-foreground">{c.email}</span>
                <ClaimedAccountLink
                  profileId={c.profileId}
                  employeeId={employeeId}
                  guardCode={c.guardCode}
                  submittedAt={c.submittedAt}
                  email={c.email}
                  isSuperAdmin={isSuperAdmin}
                />
              </li>
            ))}
          </ul>
        </div>
      )}
    </SectionCard>
  )
}

// The Glide app's "201 Documents" card, rebuilt on the app's own data: one row
// per tracked document (all 8, not Glide's 6), fixed order (see
// DOC201_PROFILE_DOC_RANK) — the same document set as the guard portal's My
// Documents page, so the two surfaces can't disagree on what needs chasing.
// Guard-only: the 201 program is guard-scoped.
function Doc201StatusValue({ row }: { row: Doc201FactRow }) {
  const s = row.submission
  if (s?.status === 'pending') {
    return <StatusChip tone="info">Renewal filed · {s.daysWaiting}d</StatusChip>
  }
  const base =
    row.state === 'expired' ? (
      <StatusChip tone="danger">Expired</StatusChip>
    ) : row.state === 'expiring' ? (
      <StatusChip tone="warning" icon="attention">
        {(row.daysUntil ?? 0) === 0 ? 'Expires today' : `Expires in ${row.daysUntil} day${row.daysUntil === 1 ? '' : 's'}`}
      </StatusChip>
    ) : row.state === 'ok' ? (
      <StatusChip tone="success">OK</StatusChip>
    ) : (
      <span className="text-muted-foreground">No record</span>
    )
  if (s?.status !== 'rejected') return base
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {base} <StatusChip tone="danger">Rejected</StatusChip>
    </span>
  )
}

function Doc201Badge({ rows }: { rows: Doc201FactRow[] }) {
  const pending = rows.filter((r) => r.submission?.status === 'pending').length
  const rejected = rows.filter((r) => r.submission?.status === 'rejected').length
  // A doc that is both expired AND rejected counts in both chips — deliberate,
  // not a double-count bug. Rejection clears the pending marker (the lapse is
  // live again), so `expired` and `rejected` are true, distinct facts about
  // the same row; only `pending` gets the exclusion above.
  const expired = rows.filter((r) => r.submission?.status !== 'pending' && r.state === 'expired').length
  const expiring = rows.filter((r) => r.submission?.status !== 'pending' && r.state === 'expiring').length
  if (expired === 0 && expiring === 0 && pending === 0 && rejected === 0) return null
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {(expired > 0 || expiring > 0) && (
        <StatusChip tone={expired > 0 ? 'danger' : 'warning'} icon="attention" className="whitespace-nowrap">
          {expired > 0 && `${expired} expired`}
          {expired > 0 && expiring > 0 && ' · '}
          {expiring > 0 && `${expiring} expiring`}
        </StatusChip>
      )}
      {pending > 0 && <StatusChip tone="info" className="whitespace-nowrap">{pending} awaiting</StatusChip>}
      {rejected > 0 && <StatusChip tone="danger" className="whitespace-nowrap">{rejected} rejected</StatusChip>}
    </span>
  )
}

// One line per open renewal submission, above the table so nothing urgent can
// hide below the fold. The age turns amber past the same 3-day SLA the daily
// doc201_renewal.aging admin nudge uses — one threshold, one truth.
function Doc201PendingCallout({ rows, employeeId }: { rows: Doc201FactRow[]; employeeId: string }) {
  const open = rows.filter((r) => r.submission)
  if (open.length === 0) return null
  const queueHref = `/dashboard/admin/deployment/expiring-files?tab=renewals&remp=${employeeId}`
  const days = (n: number) => (n === 0 ? 'today' : `${n} day${n === 1 ? '' : 's'} ago`)
  return (
    <div className="mb-3 rounded-md border border-info-fg/30 bg-info-bg px-3 py-2 space-y-1.5">
      {open.map((r) => {
        const s = r.submission!
        const filer = s.selfSubmitted ? 'the guard' : 'their supervisor'
        if (s.status === 'pending') {
          return (
            <p key={r.key} className="text-xs text-info-fg">
              <Clock className="inline w-3.5 h-3.5 -mt-0.5 mr-1" aria-hidden="true" />
              <span className="font-medium">{DOC201_GRID_FULL_LABELS[r.key]}</span> — renewal filed{' '}
              <span className={s.daysWaiting > RENEWAL_AGING_THRESHOLD_DAYS ? 'font-semibold text-warning-fg' : undefined}>
                {days(s.daysWaiting)}
              </span>{' '}
              by {filer}, awaiting verification · proposed expiry {formatDate(s.proposedExpiry)}
            </p>
          )
        }
        return (
          <p key={r.key} className="text-xs text-warning-fg">
            <AlertTriangle className="inline w-3.5 h-3.5 -mt-0.5 mr-1" aria-hidden="true" />
            <span className="font-medium">{DOC201_GRID_FULL_LABELS[r.key]}</span> — rejected{' '}
            {s.daysSinceDecided != null ? days(s.daysSinceDecided) : ''}
            {s.decidedByName ? ` by ${s.decidedByName}` : ''}
            {s.rejectedReason ? `: “${s.rejectedReason}”` : ''} · needs re-filing by {filer}
          </p>
        )
      })}
      <p className="pt-0.5 text-xs">
        <Link href={queueHref} className={cn(TAP_MD, 'inline-flex items-center font-medium text-link hover:underline')}>
          Open renewals queue →
        </Link>
      </p>
    </div>
  )
}

function Doc201DocumentsCard({
  rows, employeeId, href, canFile = false, onFileRenewal,
}: {
  rows: Doc201FactRow[]
  employeeId: string
  href: string
  /** HR-edit admins get a per-row "File renewal" quick action. */
  canFile?: boolean
  onFileRenewal?: (r: Doc201FactRow) => void
}) {
  return (
    <SectionCard title="201 Documents" titleHref={href} badge={<Doc201Badge rows={rows} />}>
      <Doc201PendingCallout rows={rows} employeeId={employeeId} />
      <ProfileTable
        rows={rows}
        rowKey={(r) => r.key}
        columns={[
          {
            id: 'document',
            label: 'Document',
            card: 'name',
            render: (r) => (
              <Link href={href} className={cn(TAP_MD, 'inline-flex items-center break-words hover:text-link hover:underline')}>
                {DOC201_GRID_FULL_LABELS[r.key]}
              </Link>
            ),
          },
          { id: 'status', label: 'Status', card: 'chip', render: (r) => <Doc201StatusValue row={r} /> },
          { id: 'expiration', label: 'Expiration', card: 'fact', render: (r) => (r.expiryDate ? formatDate(r.expiryDate) : '—') },
          ...(canFile
            ? [{
                id: 'file-renewal',
                label: <span className="sr-only">Action</span>,
                cardLabel: '',
                card: 'mainAction' as const,
                // A pending row already has an open submission — the server
                // enforces one-pending-per-doc, so offering the button here
                // would only ever produce a dead click.
                render: (r: Doc201FactRow) =>
                  r.submission?.status === 'pending' ? null : (
                    <button
                      type="button"
                      onClick={() => onFileRenewal?.(r)}
                      className={cn(TAP_MD, 'whitespace-nowrap text-xs text-link hover:underline')}
                    >
                      File renewal
                    </button>
                  ),
              }]
            : []),
        ]}
      />
    </SectionCard>
  )
}

function OverviewTab({ emp, detachmentName, employmentHistory, episodes, lastReport, nonConformingTags, nonConformingTagsFailed, disciplineSummary, profileFacts, tabHref, linkedAccounts, claimCandidates, canEditHr = false, isSuperAdmin = false, editHistoryPanel = null, today, nowMs }: { emp: Emp; detachmentName: string; employmentHistory: Emp[]; episodes: EpisodeWithContext[] | null; lastReport: LastReport; nonConformingTags: TagRow[]; nonConformingTagsFailed: boolean; disciplineSummary: DisciplineSummaryCounts; profileFacts: ProfileFacts; tabHref: (slug: ServerTabSlug) => string; linkedAccounts: LinkedAccount[]; claimCandidates: ClaimCandidate[]; canEditHr?: boolean; isSuperAdmin?: boolean; editHistoryPanel?: React.ReactNode; today: string; nowMs: number }) {
  const now = new Date(nowMs)
  const [renewalTarget, setRenewalTarget] = useState<RenewalTarget | null>(null)
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div className="space-y-4">
        <LinkedAccountsCard employeeId={emp.id} employeeStatus={emp.status} employeeType={emp.employee_type} accounts={linkedAccounts} claimCandidates={claimCandidates} canEditHr={canEditHr} isSuperAdmin={isSuperAdmin} />

        {/* "Latest Uniform Release" read `employees.latest_uniform_release` — a
            Glide-port column that is 0/11,211 populated and that no form in the
            app writes, so it could only ever render "—". The real issues live in
            `uniform_releases` (the profile's own Uniform Releases tab), so the
            row reads the latest one from there and drills into that tab.
            "Latest Vitamins Release" sat beside it with the same dead column and
            no table anywhere in the schema — dropped rather than kept as a date
            that can never be filled. */}
        <SectionCard title="Basic Information">
          <InfoRow label="Years of Service" value={yearsOfService(emp.start_date, today)} />
          <InfoRow label="Net Worth" value={emp.net_worth ? `₱ ${Number(emp.net_worth).toLocaleString('en-PH', { minimumFractionDigits: 2 })}` : null} />
          <InfoRow label="With ATM" value={emp.with_atm ? 'Yes' : 'No'} />
          <InfoRow
            label="Latest Uniform Release"
            value={
              profileFacts.uniformIssuedAt
                ? `${formatDate(profileFacts.uniformIssuedAt)}${profileFacts.uniformCount > 1 ? ` · ${profileFacts.uniformCount} issued` : ''}`
                : 'None issued'
            }
            href={tabHref('uniform-releases')}
          />
        </SectionCard>

        {/* Every row was a hardcoded "0" before — see lib/employee-profile/
            discipline-summary.ts for why ATD / 1 WIP / Commendations are gone
            rather than kept as decorative zeros. */}
        <SectionCard
          title="Discipline Summary"
          titleHref={tabHref('discipline-information')}
          badge={<DisciplineSummaryBadge counts={disciplineSummary} />}
        >
          <InfoRow label="Offenses" value={disciplineSummary.offenses} href={tabHref('offenses')} />
          <InfoRow label="Warnings" value={disciplineSummary.warnings} href={tabHref('offenses')} />
          <InfoRow
            label="Disciplinary Records"
            value={disciplineSummary.disciplinaryRecords}
            href={tabHref('discipline-information')}
          />
          <InfoRow label="IAS Cases" value={disciplineSummary.iasCases} href={tabHref('discipline-information')} />
          <InfoRow label="Memorandums" value={disciplineSummary.memorandums} href={tabHref('discipline-information')} />
        </SectionCard>

        <SectionCard
          title="Post Assignment Details"
          titleHref={`/dashboard/admin/human-resources/fit?employeeId=${emp.id}`}
        >
          {/* `employees.distance_from_home` is 0/11,211 populated with no writer
              — the real home→site distance is geocoded per candidate site by the
              Placement Finder (`lib/fit/data.ts`), which is far too heavy to run
              on the Overview. So the row hands off the same way Job Fit does
              instead of rendering a permanent "—". `travel_time` IS populated
              (1,647 rows), so it still shows its value. */}
          <InfoRow
            label="Distance from Home"
            value={<span className="text-link">View nearest sites →</span>}
            href={`/dashboard/admin/human-resources/placement-finder?employeeId=${emp.id}`}
          />
          <InfoRow
            label="Travel Time"
            value={<TravelTimeValue raw={emp.travel_time} />}
            href={`/dashboard/admin/human-resources/placement-finder?employeeId=${emp.id}`}
          />
          {/* Job fit is computed against every candidate site (lib/fit) — far
              too heavy to score on the Overview, so the row hands off to the
              dashboard that does it rather than showing a permanent "—". */}
          <InfoRow
            label="Job Fit Percentage"
            value={<span className="text-link">View fit analysis →</span>}
            href={`/dashboard/admin/human-resources/fit?employeeId=${emp.id}`}
          />
        </SectionCard>

        <LastProfileUpdateCard empId={emp.id} lastReport={lastReport} />
      </div>

      <div className="space-y-4">
        {emp.employee_type === 'guard' && (
          <Doc201DocumentsCard
            rows={profileFacts.doc201}
            employeeId={emp.id}
            href={tabHref('documents')}
            canFile={canEditHr}
            onFileRenewal={(r) => setRenewalTarget({ guardId: emp.id, guardName: emp.full_name ?? '', docKey: r.key, currentExpiry: r.expiryDate })}
          />
        )}
        {emp.employee_type === 'guard' && canEditHr && (
          <RenewalSubmitDialog
            target={renewalTarget}
            onClose={() => setRenewalTarget(null)}
            actions={{ submit: submitProfileDoc201Renewal, loadAddress: loadProfileRenewalAddress }}
            hardCopy={{ audience: 'hr', today }}
          />
        )}

        {/*
          Prefer the episode timeline: `employmentHistory` is employees rows
          grouped by person_group_id, and a guard who left and was rehired keeps
          ONE employees row — so their two or three real stints collapse into a
          single row whose start_date is the latest hire and whose end_date was
          (until 20260728000000) the PREVIOUS exit, reading as an impossible
          "started 2026-07-17, ended 2024-10-04, On Duty".

          Fall back to the employees-row table when there are no episodes:
          189 supervisors / SAs predate the episodes table and would otherwise
          get "No employment episodes on file." where they used to see a row.
        */}
        <SectionCard title="Employment History">
          {episodes === null ? (
            <LoadFailedAlert what="the employment history" />
          ) : episodes.length > 0 ? (
            <EmploymentHistoryTimeline episodes={episodes} currentEmployeeId={emp.id} editable={canEditHr} />
          ) : (
            <ProfileTable
              rows={employmentHistory.length > 0 ? employmentHistory : [emp]}
              rowKey={(h) => String(h.id ?? `${h.guard_code}-${h.start_date}`)}
              columns={[
                { id: 'type', label: 'Employment type', card: 'name', render: (h) => h.employment_type?.replace(/_/g, ' ') ?? '—' },
                { id: 'code', label: 'Guard code', card: 'code', render: (h) => h.guard_code ?? '—' },
                { id: 'start', label: 'Start date', card: 'fact', render: (h) => formatDate(h.start_date) },
                { id: 'end', label: 'End date', render: (h) => formatDate(h.end_date) },
                { id: 'status', label: 'Status', card: 'chip', render: (h) => <StatusBadge status={h.status} noticeSequence={h.awol_notice_sequence} /> },
              ]}
            />
          )}
        </SectionCard>

        <SectionCard
          title="Non-Conforming Tags"
          titleHref={`/dashboard/admin/non-conforming-tags?employee=${emp.id}&status=all`}
          badge={<NonConformingTagsBadge tags={nonConformingTags} now={now} />}
          action={
            // Mirrors createNonConformingTag's own requireSectionEdit('human-resources')
            // gate, and the /non-conforming-tags/new page now redirects a
            // read-only classification outright — so this link would dead-end.
            canEditHr ? (
              <Link
                href={`/dashboard/admin/non-conforming-tags/new?employee=${emp.id}`}
                className={cn(TAP_MD, 'inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-xs font-medium text-foreground hover:bg-muted whitespace-nowrap')}
              >
                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                </svg>
                Add tag
              </Link>
            ) : undefined
          }
        >
          <NonConformingTagsTable rows={nonConformingTags} variant="embedded" canEdit={canEditHr} nowMs={nowMs} loadFailed={nonConformingTagsFailed} />
        </SectionCard>
      </div>
      {editHistoryPanel && <div className="lg:col-span-2">{editHistoryPanel}</div>}
    </div>
  )
}

// APE / Chest-PA verdict, coloured by urgency. A lapsed medical is the one
// thing on this card that needs chasing, so it can't read the same as a valid
// one — but "no records on file" stays neutral grey: it's a gap in the 201
// file, not a proven lapse.
function MedicalStatusValue({ status }: { status: ProfileFacts['medical'] }) {
  const tone =
    status.state === 'expired'
      ? 'text-danger-fg'
      : status.state === 'expiring'
        ? 'text-warning-fg'
        : status.state === 'ok'
          ? 'text-success-fg'
          : 'text-muted-foreground'
  return <span className={tone}>{status.summary}</span>
}

function GuardProfilingTab({ emp, detachmentName, disciplineSummary, profileFacts, priorEmployment, headerExperience, tabHref, employmentHref, today }: { emp: Emp; detachmentName: string; disciplineSummary: DisciplineSummaryCounts; profileFacts: ProfileFacts; priorEmployment: PriorEmploymentRow[] | null; headerExperience: { ewYears: number; outsideYears: number } | null; tabHref: (slug: ServerTabSlug) => string; employmentHref: string; today: string }) {
  // "Previous Agencies Employed" was a hardcoded "—". The structured rows live
  // in `employee_prior_employment` (the Employment tab's Previous Employment
  // card), already loaded for this page — so count DISTINCT employers, since
  // two stints at one agency is still one agency.
  const agencies = [...new Set((priorEmployment ?? []).map((r) => r.employer_name?.trim()).filter(Boolean) as string[])]
  const agenciesValue =
    priorEmployment === null
      ? <span className="text-danger-fg">Couldn&apos;t load</span>
      : agencies.length === 0
      ? <span className="text-muted-foreground">None on file</span>
      : `${agencies.length} — ${agencies.slice(0, 2).join(', ')}${agencies.length > 2 ? ` +${agencies.length - 2}` : ''}`

  // "Years of Experience" rendered yearsOfService(start_date) — byte-identical
  // to "Years of Service" on Basic Information and "Length of Service" on
  // Detailed History, and blind to time served before Eagle Watch. The real
  // interval-merged figure (episodes + prior employment) is already fetched for
  // the header chip, so use it and only fall back when it's unavailable.
  const experienceValue = headerExperience
    ? `${(headerExperience.ewYears + headerExperience.outsideYears).toFixed(1)} yrs${headerExperience.outsideYears > 0 ? ` · ${headerExperience.outsideYears.toFixed(1)} outside` : ''}`
    : yearsOfService(emp.start_date, today)

  return (
    <div>
      <SectionCard title="Guard Profiling Information">
        <div className="max-w-2xl space-y-1">
          <InfoRow label="Name" value={emp.full_name} />
          <InfoRow label="Current Employment Status" value={emp.employment_type?.replace(/_/g, ' ')} />
          <InfoRow label="Current Detachment" value={detachmentName || '—'} />
          <InfoRow label="Current Address" value={<AddressValue emp={emp} />} />
          <InfoRow label="Age" value={age(emp.birth_date, today)} />
          <InfoRow label="Height" value={emp.height_feet != null ? `${emp.height_feet}'${emp.height_inches ?? 0}"` : null} />
          {/* Was a hardcoded "—" with no column behind it. The medical officer
              owns exactly two 201 docs (APE + Chest PA, DOC201_MEDICAL_KEYS),
              so the row reports their expiry verdict and drills into the
              201 Files tab that holds the records. */}
          <InfoRow
            label="Health Status (Medical)"
            value={<MedicalStatusValue status={profileFacts.medical} />}
            href={tabHref('documents')}
          />
          <InfoRow label="Educational Attainment" value={emp.educational_attainment} />
          {/* Was a hardcoded "0" — the same `employee_offenses` count the
              Overview's Discipline Summary already reads, drilling to the same
              tab. 6,017 rows exist, so this was actively wrong, not just blank. */}
          <InfoRow label="Past Offenses" value={disciplineSummary.offenses} href={tabHref('offenses')} />
          <InfoRow label="Years of Experience" value={experienceValue} href={employmentHref} />
          <InfoRow label="Previous Agencies Employed" value={agenciesValue} href={employmentHref} />
          <InfoRow label="Civil Status" value={emp.civil_status} />
          {/* "Province" was here. `employees.province` is 0/11,211 populated and
              the edit form only carries it as a hidden passthrough — it has no
              input, so nothing can ever fill it. The Current Address row above
              already concatenates province when one exists, so the standalone
              row was a guaranteed "—" AND a duplicate. */}
          <InfoRow label="Pre-Orientation Score" value={emp.pre_orientation_score} />
        </div>
      </SectionCard>
    </div>
  )
}

function DetailedHistoryTab({ emp, profileFacts, tabHref, today }: { emp: Emp; profileFacts: ProfileFacts; tabHref: (slug: ServerTabSlug) => string; today: string }) {
  return (
    <div>
      <SectionCard title="Detailed History per Employment">
        <div className="max-w-2xl space-y-1">
          <InfoRow label="Status" value={<StatusBadge status={emp.status} noticeSequence={emp.awol_notice_sequence} />} />
          {/* "Regularization Date" (`employees.regularization_date`) and
              "Remarks" (`employees.remarks`) were removed alongside the earlier
              "Authority to Deduct" drop: both are Glide-port columns with no
              input on any form in the app — 0/11,211 and 1/11,211 populated
              respectively — so neither could ever show anything but "—". */}
          <InfoRow label="Length of Service" value={yearsOfService(emp.start_date, today)} />
          <InfoRow label="Net Worth" value={emp.net_worth ? `₱ ${Number(emp.net_worth).toLocaleString('en-PH', { minimumFractionDigits: 2 })}` : '—'} />
          {/* Read the dead `employees.supervisor_appraisal_score` column. Real
              reviews live in `employee_appraisals.overall_rating` behind the
              profile's own Appraisals tab, so show the latest one (by the
              period it covers) and drill through to the rest. */}
          <InfoRow
            label="Supervisor Appraisal Score"
            value={
              profileFacts.appraisalRating != null
                ? `${profileFacts.appraisalRating}${profileFacts.appraisalPeriodEnd ? ` · ${formatDate(profileFacts.appraisalPeriodEnd)}` : ''}${profileFacts.appraisalCount > 1 ? ` · ${profileFacts.appraisalCount} on file` : ''}`
                : <span className="text-muted-foreground">No appraisals on file</span>
            }
            href={tabHref('appraisals')}
          />
        </div>
      </SectionCard>
    </div>
  )
}

// `employee_contacts` rows are free-form `{ contact_type, value }` pairs (e.g.
// "Mobile" / "Landline" / "Email"). Treat a value as a phone — and render it as
// a tap-to-call PhoneNumber — when it carries enough digits and isn't an email.
function isPhoneish(value: string): boolean {
  if (value.includes('@')) return false
  return (value.match(/\d/g)?.length ?? 0) >= 7
}

function PersonalTab({ emp, dependents, contacts, dependentsFailed, contactsFailed, today }: { emp: Emp; dependents: any[]; contacts: any[]; dependentsFailed: boolean; contactsFailed: boolean; today: string }) {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div className="space-y-4">
        <SectionCard title="Personal Information">
          <div className="space-y-1">
            <InfoRow label="Full name" value={emp.full_name} />
            <InfoRow label="Gender" value={emp.gender} />
            <InfoRow label="Age" value={age(emp.birth_date, today)} />
            <InfoRow label="Birth" value={formatDate(emp.birth_date)} />
            <InfoRow label="Civ Status" value={emp.civil_status} />
            <InfoRow label="Religion" value={emp.religion} />
            <InfoRow label="Height" value={emp.height_feet != null ? `${emp.height_feet}'${emp.height_inches ?? 0}"` : null} />
            {/* "Build" / "Personality" / "Writing" were here. Same defect class
                as the four rows dropped from the Overview cards: `employees.build`,
                `.personality` and `.writing` are parsed by employee-form-parse.ts
                but no form in the app renders an input for them, and all three
                are 0/11,211 populated — a guaranteed "—" on every profile.
                "Language", "Skills" and "Health" below look identical in the DB
                (also 0/11,211) but are KEPT: the edit form does render inputs for
                them, so they're merely unfilled, not unfillable. */}
            <InfoRow label="Educational Attainment" value={emp.educational_attainment} />
            <InfoRow label="Language" value={emp.language} />
            <InfoRow label="Skills" value={emp.skills} />
            <InfoRow label="Health" value={emp.health} />
            <InfoRow label="Temporary Residence" value={emp.temporary_residence} />
            <InfoRow label="Frequency of Seeing Wife" value={emp.frequency_of_seeing_wife} />
          </div>
        </SectionCard>

        <SectionCard title="Contact">
          {contactsFailed ? (
            <LoadFailedAlert what="the contact numbers" />
          ) : contacts.length > 0 ? (
            <ProfileTable
              rows={contacts.map((c: any, i: number) => ({ key: String(c.id ?? i), type: c.contact_type as string, value: c.value as string | null }))}
              rowKey={(c) => c.key}
              columns={[
                { id: 'type', label: 'Type', card: 'name', render: (c) => c.type },
                {
                  id: 'value',
                  label: 'Value',
                  card: 'fact',
                  render: (c) => (isPhoneish(String(c.value ?? '')) ? <PhoneNumber value={c.value} /> : (c.value ?? '—')),
                },
              ]}
            />
          ) : (
            <InfoRow label="Contact Number" value={<PhoneNumber value={emp.contact_number} />} />
          )}
        </SectionCard>

        <SectionCard title="Family">
          <div className="space-y-1">
            <InfoRow label="Father" value={emp.father_name} />
            <InfoRow label="Father's Occupation" value={emp.father_occupation} />
            <InfoRow label="Mother" value={emp.mother_name} />
            <InfoRow label="Mother's Occupation" value={emp.mother_occupation} />
          </div>
        </SectionCard>
      </div>

      <div className="space-y-4">
        <SectionCard title="Current Address">
          <div className="space-y-1">
            <InfoRow label="Address" value={<AddressValue emp={emp} />} />
            <InfoRow label="Confirmed" value={emp.address_is_confirmed ? 'Yes' : 'No'} />
            <InfoRow label="Mode of Transportation" value={emp.mode_of_transportation} />
            <InfoRow label="Travel Time" value={<TravelTimeValue raw={emp.travel_time} />} />
          </div>
        </SectionCard>

        <SectionCard title="Dependents">
          {dependentsFailed ? (
            <LoadFailedAlert what="the dependents" />
          ) : dependents.length === 0 ? (
            <EmptyState kind="nothing-yet" message="No dependents on file." />
          ) : (
            <ProfileTable
              rows={dependents.map((d: any, i: number) => ({ key: String(d.id ?? i), name: d.name as string, relation: d.relation as string | null, birthDate: d.birth_date as string | null }))}
              rowKey={(d) => d.key}
              columns={[
                { id: 'name', label: 'Name', card: 'name', render: (d) => d.name },
                { id: 'relation', label: 'Relation', card: 'fact', render: (d) => d.relation ?? '—' },
                { id: 'birth', label: 'Birth date', render: (d) => formatDate(d.birthDate) },
              ]}
            />
          )}
        </SectionCard>
      </div>
    </div>
  )
}

type ReclassificationEntry = {
  id: string
  from_type: string
  to_type: string
  direction: string
  reason: string | null
  changed_at: string
}

function EmploymentTab({
  emp,
  episodes,
  reclassifications = [],
  reclassificationsFailed = false,
  priorEmployment = [],
  serviceAwards = [],
  canEditHr = false,
  today,
}: {
  emp: Emp
  /** null = the read failed (the section says so); [] = none on file. */
  episodes: EpisodeWithContext[] | null
  reclassifications?: ReclassificationEntry[]
  /** The role changes read failed: the history card says so. */
  reclassificationsFailed?: boolean
  /** Server-rendered position history for the supervisor tab; null without the right to view it. */
  positionHistory?: React.ReactNode
  /** null = the read failed (the card says so); [] = none on file. */
  priorEmployment?: PriorEmploymentRow[] | null
  serviceAwards?: ServiceAwardRow[]
  canEditHr?: boolean
  today: string
}) {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div className="space-y-4">
        <SectionCard title="Employment Information">
          <div className="space-y-1">
            <InfoRow label="Employee Type" value={emp.employment_type?.replace(/_/g, ' ')} />
            <InfoRow label="Position" value={emp.position} />
            <InfoRow label="Guard Code" value={emp.guard_code} />
            <InfoRow label="Start Date" value={formatDate(emp.start_date)} />
            <InfoRow label="End Date" value={formatDate(emp.end_date)} />
            <InfoRow label="Years of Service" value={yearsOfService(emp.start_date, today)} />
          </div>
        </SectionCard>

        <SectionCard title="Employment History">
          {episodes === null ? (
            <LoadFailedAlert what="the employment history" />
          ) : (
            <EmploymentHistoryTimeline episodes={episodes} currentEmployeeId={emp.id} editable={canEditHr} />
          )}
        </SectionCard>

        {emp.employee_type === 'guard' && (
          <div id="previous-employment" className="scroll-mt-20">
            <SectionCard title="Previous Employment (outside Eagle Watch)">
              <PriorEmploymentCard rows={priorEmployment} employeeId={emp.id} canEdit={canEditHr} />
            </SectionCard>
          </div>
        )}

        {emp.employee_type === 'guard' && (
          <div id="service-awards" className="scroll-mt-20">
            <SectionCard title="Service Awards">
              <ServiceAwardsCard rows={serviceAwards} employeeName={emp.full_name ?? undefined} />
            </SectionCard>
          </div>
        )}

        {reclassificationsFailed && <LoadFailedAlert what="the reclassification history" />}

        {reclassifications.length > 0 && (
          <SectionCard title="Reclassification History">
            <ol className="space-y-3 relative">
              {reclassifications.map((r) => (
                <li key={r.id} className="relative pl-6">
                  <span
                    className={`absolute left-0 top-2 w-3 h-3 rounded-full ${
                      r.direction === 'promote' ? 'bg-emerald-500' : r.direction === 'lateral' ? 'bg-sky-500' : 'bg-amber-500'
                    }`}
                    aria-hidden
                  />
                  <div className="text-sm text-foreground">
                    <span className="font-medium">
                      {reclassifyDirectionLabel(r.direction)}:
                    </span>{' '}
                    {r.from_type} → {r.to_type}
                    {r.reason ? ` — ${r.reason}` : ''}{' '}
                    <span className="text-muted-foreground">
                      ({new Date(r.changed_at).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' })})
                    </span>
                  </div>
                </li>
              ))}
            </ol>
          </SectionCard>
        )}

        <SectionCard title="Government Numbers">
          <div className="space-y-1">
            <InfoRow label="SSS no." value={emp.sss_number} />
            <InfoRow label="BIR TIN" value={emp.bir_tin} />
            <InfoRow label="PhilHealth PRN" value={emp.philhealth_prn} />
            <InfoRow label="HDMF ID" value={emp.hdmf_id} />
          </div>
        </SectionCard>

        <SectionCard title="ATM Account">
          {emp.atm_bank_name || emp.atm_number || emp.atm_card_number ? (
            <ProfileTable
              rows={[emp]}
              rowKey={(e) => String(e.id)}
              columns={[
                { id: 'bank', label: 'Bank name', card: 'name', render: (e) => e.atm_bank_name || '—' },
                { id: 'atm', label: 'ATM number', card: 'fact', render: (e) => e.atm_number ?? '—' },
                { id: 'card', label: 'Card number', render: (e) => e.atm_card_number ?? '—' },
              ]}
            />
          ) : (
            <EmptyState kind="nothing-yet" message="No ATM account on file." />
          )}
        </SectionCard>
      </div>

      <div className="space-y-4">
        <SectionCard title="Oral Exam">
          <NotRecordedYet what="Oral exam results" />
        </SectionCard>

        <SectionCard title="Pre Orientation Exam">
          <NotRecordedYet what="Pre-orientation exam results" />
        </SectionCard>

        <SectionCard title="Preferred NCR Posts">
          <NotRecordedYet what="Preferred NCR posts" />
        </SectionCard>

        <SectionCard title="Preferred Provincial Posts">
          <NotRecordedYet what="Preferred provincial posts" />
        </SectionCard>
      </div>
    </div>
  )
}

function PlaceholderTab({ name }: { name: string }) {
  return (
    <Panel>
      <EmptyState kind="nothing-yet" message={`${name} are coming soon.`} />
    </Panel>
  )
}

/** One `v_training_required_complete` row, plus its curriculum's display name. */
export type TrainingEnrollmentSummary = {
  curriculumId: string
  curriculumName: string
  enrollment_status: string
  overall_pct: number
  required_complete: boolean
  required_modules_complete: number
  required_modules_total: number
}

/** Answers "why isn't this person enrolled?" without a SQL round-trip.
 *
 *  Enrollment is resolved in two places — a throttled sync on any dashboard
 *  load, and the 09:00 nightly sweep — and BOTH skip employees with no linked
 *  auth user, because enrolling someone who can never sign in just creates a
 *  row that ages into a notification nobody can action. That single rule
 *  explains the overwhelming majority of "not enrolled", so name it here
 *  rather than making HR infer it from an empty card. */
function EnrollmentSyncNote({
  syncedAt,
  hasAccount,
  isEnrolled,
}: {
  syncedAt?: string | null
  hasAccount: boolean
  isEnrolled: boolean
}) {
  const gap = describeEnrollmentGap({ isEnrolled, hasAccount, syncedAt })

  if (gap.kind === 'enrolled') {
    return (
      <p className="mt-3 border-t pt-2 text-xs text-muted-foreground">
        {gap.syncedAt
          ? `Enrollment last resolved ${formatLastUpdate(gap.syncedAt)}.`
          : 'Enrollment has not been re-checked since this feature shipped.'}
      </p>
    )
  }

  if (gap.kind === 'no_account') {
    return (
      <div className="mt-3 rounded border border-warning-border bg-warning-surface px-2.5 py-2">
        <p className="text-xs font-medium text-warning-fg-strong">No portal account — nothing can enrol them</p>
        <p className="mt-0.5 text-xs text-warning-fg">
          Enrollment is only resolved for employees with a linked account, so this stays empty
          until they have one. Invite them and it resolves on their first sign-in.
        </p>
        <Link
          href="/dashboard/admin/training/dashboard?invite=all_unprovisioned"
          className={cn(TAP_MD, 'mt-1.5 inline-block text-xs font-medium text-warning-fg-strong underline hover:no-underline')}
        >
          Open bulk invite →
        </Link>
      </div>
    )
  }

  if (gap.kind === 'never_synced') {
    return (
      <p className="mt-3 text-xs text-muted-foreground">
        They have an account, but enrollment has not been resolved yet. It runs on their next
        portal visit, or in the nightly sweep at 09:00.
      </p>
    )
  }

  return (
    <div className="mt-3 text-xs text-muted-foreground">
      <p>Checked {formatLastUpdate(gap.syncedAt)} — no training track targets this employee.</p>
      <Link
        href="/dashboard/admin/training"
        className={cn(TAP_MD, 'mt-1 inline-block font-medium text-link hover:underline')}
      >
        Review curriculum assignments →
      </Link>
    </div>
  )
}

// LMS onboarding + re-certification surface, relocated from the inline header
// chips into a dedicated tab. Reuses the data already loaded for the page
// (training enrollments, recert summary, per-module certifications).
function TrainingTab({
  trainings,
  trainingFailed = false,
  recert,
  certifications,
  curriculumCerts,
  employeeId,
  dashboardSearchToken,
  enrollmentSyncedAt,
  hasAccount = false,
}: {
  /** One entry per enrollment — a client-track guard is enrolled in that
   *  curriculum AND in New Guard Onboarding, so this is a list, not one row. */
  trainings?: TrainingEnrollmentSummary[]
  /** The enrollment read failed: show an alert, never "Not enrolled in training". */
  trainingFailed?: boolean
  recert?: EmployeeRecertSummary | null
  certifications?: GuardCertificationRow[]
  curriculumCerts?: { curriculumId: string; name: string; completedAt: string }[]
  employeeId?: string
  /** Guard code (or name) used as the `?q=` term on the dashboard deep-link. */
  dashboardSearchToken?: string | null
  /** `employees.training_enrollment_synced_at` — when enrollment was last resolved. */
  enrollmentSyncedAt?: string | null
  /** Has at least one linked auth user; the precondition for being enrolled. */
  hasAccount?: boolean
}) {
  const certs = certifications ?? []
  const curr = curriculumCerts ?? []
  const enrollments = trainings ?? []
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div className="space-y-4">
        <SectionCard title="Onboarding">
          {trainingFailed ? (
            <LoadFailedAlert what="the training enrollments" />
          ) : enrollments.length === 0 ? (
            <>
              <p className="text-sm text-muted-foreground">Not enrolled in training.</p>
              <EnrollmentSyncNote
                syncedAt={enrollmentSyncedAt}
                hasAccount={hasAccount}
                isEnrolled={false}
              />
            </>
          ) : (
            <div className="space-y-4">
              {enrollments.map((training) => (
                <div key={training.curriculumId} className="space-y-2">
                  {/* Name the track only when there are several — a single
                      enrollment keeps the card as compact as it was. */}
                  {enrollments.length > 1 && (
                    <p className="text-xs font-medium text-muted-foreground break-words">{training.curriculumName}</p>
                  )}
                  {training.required_complete ? (
                    <StatusChip tone="success">Training complete</StatusChip>
                  ) : (
                    <>
                      <div className="flex items-center justify-between text-sm">
                        <span className="text-muted-foreground">Progress</span>
                        <span className="font-medium tabular-nums text-foreground">
                          {training.overall_pct}% · {training.required_modules_complete}/{training.required_modules_total} modules
                        </span>
                      </div>
                      <div
                        className="h-2 w-full rounded-full bg-muted"
                        role="progressbar"
                        aria-valuenow={training.overall_pct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuetext={`${training.overall_pct}% complete`}
                      >
                        <div className="h-2 rounded-full bg-indigo-600 transition-all" style={{ width: `${training.overall_pct}%` }} />
                      </div>
                    </>
                  )}
                  {/* Deep-link into the Training Dashboard, pre-filtered to this
                      guard with their module checklist already expanded (?row=
                      is the shell's composite row id). Answers "which modules
                      are left?" — the one thing this card can't show. */}
                  {employeeId && dashboardSearchToken && (
                    <Link
                      href={`/dashboard/admin/training/dashboard?q=${encodeURIComponent(dashboardSearchToken)}&row=${encodeURIComponent(`${employeeId}:${training.curriculumId}`)}`}
                      className={cn(TAP_MD, 'inline-block text-xs font-medium text-link hover:underline')}
                    >
                      View module checklist →
                    </Link>
                  )}
                </div>
              ))}
              <EnrollmentSyncNote
                syncedAt={enrollmentSyncedAt}
                hasAccount={hasAccount}
                isEnrolled
              />
            </div>
          )}
        </SectionCard>

        {recert && recert.latestCertAt && (
          <SectionCard title="Re-certification">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm text-muted-foreground">Last certified {fmtCertDate(recert.latestCertAt)}</span>
              {/* Pill only when the guard has recurring modules — with none,
                  worstState stays 'none' and we show the date alone. */}
              {recert.recurringTotal > 0 &&
                (recert.worstState === 'overdue' ? (
                  <StatusChip tone="danger">
                    Refresher overdue{recert.overdueCount > 1 ? ` (${recert.overdueCount})` : ''}
                  </StatusChip>
                ) : recert.worstState === 'due_soon' ? (
                  <StatusChip tone="warning" icon="attention">
                    Refresher due soon{recert.dueSoonCount > 1 ? ` (${recert.dueSoonCount})` : ''}
                  </StatusChip>
                ) : (
                  <StatusChip tone="success">Certifications up to date</StatusChip>
                ))}
            </div>
            {/* Deep-link into the Refreshers lens pre-filtered to this guard.
                Mirrors the "View module checklist →" link on the Onboarding
                card above. Shown for overdue AND due-soon, because both are
                things you'd act on; `q` matches guard code OR name on that
                lens, so dashboardSearchToken (code, name fallback) is the
                right term. The lens's own Overdue section puts the rows that
                matter at the top, so no extra state param is needed. */}
            {dashboardSearchToken && recert.recurringTotal > 0 &&
              (recert.worstState === 'overdue' || recert.worstState === 'due_soon') && (
                <Link
                  href={`/dashboard/admin/training/refreshers?q=${encodeURIComponent(dashboardSearchToken)}`}
                  className={cn(TAP_MD, 'mt-2 inline-block text-xs font-medium text-link hover:underline')}
                >
                  {recert.worstState === 'overdue'
                    ? `View ${recert.overdueCount} overdue refresher${recert.overdueCount === 1 ? '' : 's'} →`
                    : `View ${recert.dueSoonCount} refresher${recert.dueSoonCount === 1 ? '' : 's'} due soon →`}
                </Link>
              )}
          </SectionCard>
        )}
        {employeeId && curr.length > 0 && (
          <SectionCard title="Curriculum certificates">
            <ul className="space-y-2">
              {curr.map((cu) => (
                <li key={cu.curriculumId} className="flex items-center justify-between gap-3">
                  <span className="min-w-0 break-words text-sm text-foreground">{cu.name}</span>
                  <CertificateLink
                    scope="curriculum"
                    id={cu.curriculumId}
                    previewAs={employeeId}
                    subjectName={cu.name}
                    className="shrink-0"
                  />
                </li>
              ))}
            </ul>
          </SectionCard>
        )}
      </div>

      <div className="space-y-4">
        <SectionCard title="Module certifications">
          {certs.length === 0 ? (
            <p className="text-sm text-muted-foreground">No module certifications yet.</p>
          ) : (
            <ul className="space-y-2">
              {certs.map((c) => (
                <li key={`${c.moduleId}-${c.cycle}`} className="flex items-center justify-between gap-3">
                  <span className="min-w-0 break-words text-sm text-foreground">{c.moduleTitle}</span>
                  <span className="flex shrink-0 items-center gap-2">
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {c.completedAt ? fmtCertDate(c.completedAt) : '—'}
                      {c.dueAt ? ` · next due ${fmtCertDate(c.dueAt)}` : ''}
                    </span>
                    {c.recertState === 'overdue' && (
                      <StatusChip tone="danger">Overdue</StatusChip>
                    )}
                    {c.recertState === 'due_soon' && (
                      <StatusChip tone="warning" icon="attention">Due soon</StatusChip>
                    )}
                    {employeeId && c.completedAt && c.cycle > 0 && (
                      <CertificateLink scope="module" id={c.moduleId} previewAs={employeeId} subjectName={c.moduleTitle} />
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>
    </div>
  )
}

// ─── MAIN ───────────────────────────────────────────────

export default function EmployeeProfile({
  employee,
  detachmentName,
  effectiveDetachmentId = null,
  rosterHref = null,
  dependents,
  contacts,
  dependentsFailed = false,
  contactsFailed = false,
  employmentHistory,
  lastReport,
  nonConformingTags = [],
  nonConformingTagsFailed = false,
  headChip = null,
  disciplineSummary = { offenses: 0, warnings: 0, disciplinaryRecords: 0, iasCases: 0, memorandums: 0 },
  profileFacts = EMPTY_PROFILE_FACTS,
  supervisorProfile = null,
  supervisorLicenseRecord,
  supervisorSites = [],
  supervisorTrainings = [],
  supervisorAuditTimeline = null,
  supervisorAllowanceSummary = null,
  supervisorComplianceStats = null,
  supervisorReadFailed = false,
  supervisorSitesFailed = false,
  initialTab = null,
  lastAction = null,
  lastActionFailed = false,
  lastEdit = null,
  editHistoryPanel = null,
  currentAoMovementId = null,
  coachingHref = null,
  ciCoachingHref = null,
  awolLetterReturned = false,
  rehiredAfterAwol = false,
  rehireChipHref = null,
  boomerangReturn = null,
  deviationsPanel = null,
  dutyPatternPanel = null,
  movementHistoryPanel = null,
  siteHistoryPanel = null,
  dutyHistoryPanel = null,
  disciplinePanel = null,
  workExperiencePanel = null,
  appraisalsPanel = null,
  backgroundInvestigationPanel = null,
  uniformReleasesPanel = null,
  documentsPanel = null,
  awolPanel = null,
  accessibilityPanel = null,
  offensesPanel = null,
  disciplineCases12mo = 0,
  disciplineCases12moFailed = false,
  episodes = [],
  reclassifications = [],
  reclassificationsFailed = false,
  positionHistory,
  promotionOrders,
  priorEmployment = [],
  serviceAwards = [],
  canEditHr = false,
  canFileMovement = false,
  canEditTraining = false,
  canAddSlot = false,
  isSuperAdmin = false,
  headerExperience = null,
  headerTravelGrade = null,
  linkedAccounts = [],
  claimCandidates = [],
  arrivalOverlay = null,
  trainings = [],
  trainingFailed = false,
  recert = null,
  certifications = [],
  curriculumCerts,
  userId,
  today,
  nowMs,
  licenceInReview = false,
}: {
  employee: Emp
  detachmentName: string
  /** Authenticated admin's user id — for draft-autosave storage keys on
   *  the FileRequestShortcut forms. Optional: omit for display-only renders (the shortcut is not offered without it,
   *  an upload needs the signed-in id). */
  userId?: string
  /** A security-licence renewal is in review (Security License record with a pending renewal): the off-duty banner then adds its waiting note. */
  licenceInReview?: boolean
  /** Server-computed PHT calendar date (todayPHT()) — threaded to every
   *  Years of Service / Age / tenure computation so the SSR pass and the
   *  device's hydration pass agree (never derive "today" from Date.now() /
   *  new Date() inside this component). */
  today: string
  /** Server render instant (Date.now()), for isOverdue on the embedded
   *  Non-Conforming Tags card/table — same hydration-safety reason as `today`. */
  nowMs: number
  /** Current assignment, else last CLOSED episode's detachment (Bug ③
   *  Option-2) — drives the header link + navigate shortcuts. Never treat
   *  as a current assignment; that's emp.detachment_id. */
  effectiveDetachmentId?: string | null
  /** Pre-resolved supervisors-portal/roster href — null when the employee
   *  has no detachment. Computed server-side to expand across detachments
   *  sharing a Detachment Commander. */
  rosterHref?: string | null
  dependents: any[]
  contacts: any[]
  /** The dependents / contacts read failed: the Personal tab shows an alert instead of an empty table. */
  dependentsFailed?: boolean
  contactsFailed?: boolean
  employmentHistory: Emp[]
  lastReport: LastReport
  nonConformingTags?: TagRow[]
  /** The tag read failed: the Non-Conforming Tags card says so instead of "No non-conforming tags". */
  nonConformingTagsFailed?: boolean
  /** Overview "Discipline Summary" counts (server-read, plain numbers → RSC-safe). */
  disciplineSummary?: DisciplineSummaryCounts
  profileFacts?: ProfileFacts
  supervisorProfile?: SupervisorProfile | null
  /** Security License record dates for the read-only issue-date line on the Supervisor Profile tab. */
  supervisorLicenseRecord?: LicenseRecordFact
  supervisorSites?: AssignedSite[]
  supervisorTrainings?: TrainingEntry[]
  supervisorAuditTimeline?: React.ReactNode
  /** Pre-rendered cross-detachment allowance summary (server-rendered). */
  supervisorAllowanceSummary?: React.ReactNode
  /** RBTD filing-quality stats for the supervisor, past 12 months. Null when
   *  the employee has no linked auth account (never filed via the app). */
  supervisorComplianceStats?: ComplianceStats | null
  /** The supervisor profile or training read failed: the tab shows an alert instead of the form (a Save would overwrite real data). */
  supervisorReadFailed?: boolean
  /** The assigned-sites read failed. */
  supervisorSitesFailed?: boolean
  /** Tab name from `?tab=` URL param. May be a display label or a slug. */
  initialTab?: string | null
  /** Most recent guard movement / request, forwarded to ProfileHeaderCard. */
  lastAction?: { kind: 'movement' | 'request'; label: string; at: string } | null
  /** The "Last action" read failed (null alone means "none yet"). */
  lastActionFailed?: boolean
  /** "Last edited by" header line (#2746); null renders nothing. */
  lastEdit?: LastEdit | null
  /** Server-rendered Edit history panel, shown at the end of the Overview tab for every employee type. */
  editHistoryPanel?: React.ReactNode
  /** Latest live Assignment Order movement id, forwarded to ProfileHeaderCard
   *  for the header's "Print AO" shortcut. Null when the guard has no live AO. */
  currentAoMovementId?: string | null
  /** The guard's UIR AI coaching card (3d U1), set by the server page only for a guard and an eligible viewer.
   *  Forwarded to ProfileHeaderCard; ignored for a non-guard. */
  coachingHref?: string | null
  /** The SA's Critical Incident AI coaching page (3d-2), set by the server page only for an SA and an eligible viewer.
   *  Forwarded to ProfileHeaderCard; ignored for a non-SA. */
  ciCoachingHref?: string | null
  /** True when the guard's latest AWOL letter came back undelivered — forwarded
   *  to ProfileHeaderCard to render a small amber "letter returned" marker. */
  awolLetterReturned?: boolean
  /** True when this guard is back in play after a prior stint that ended in
   *  permanent AWOL (PR12, derived). Forwarded to ProfileHeaderCard as an
   *  amber marker under the status pill. */
  rehiredAfterAwol?: boolean
  /** Deep link for the marker — discipline case when linked, else the
   *  profile AWOL tab. */
  rehireChipHref?: string | null
  /** Set when the current stint began within 6 months of the previous
   *  terminal exit (lib/experience/boomerang.ts:boomerangStint) — forwarded
   *  to ProfileHeaderCard as an emerald marker under the status pill. */
  boomerangReturn?: import('@/lib/experience/boomerang').BoomerangStint | null
  /** Server-rendered panel for the Deviations tab (set when `?tab=deviations`). */
  deviationsPanel?: React.ReactNode
  /** Server-rendered panel for the Duty Pattern tab (set when `?tab=duty-pattern`). */
  dutyPatternPanel?: React.ReactNode
  /** Server-rendered panel for the Movement History tab (set when `?tab=movement-history`). */
  movementHistoryPanel?: React.ReactNode
  /** Server-rendered panel for the Site History tab (set when `?tab=site-history`). */
  siteHistoryPanel?: React.ReactNode
  /** Server-rendered panel for the Duty History tab (set when `?tab=duty-history`). */
  dutyHistoryPanel?: React.ReactNode
  /** Server-rendered panel for the Discipline Information tab (set when `?tab=discipline-information`). */
  disciplinePanel?: React.ReactNode
  /** Server-rendered panel for the Work Experience tab (set when `?tab=work-experience`). */
  workExperiencePanel?: React.ReactNode
  /** Server-rendered panel for the Appraisals tab (set when `?tab=appraisals`). */
  appraisalsPanel?: React.ReactNode
  /** Server-rendered panel for the Background Investigation tab (set when `?tab=background-investigation`). */
  backgroundInvestigationPanel?: React.ReactNode
  /** Server-rendered panel for the Uniform Releases tab (set when `?tab=uniform-releases`). */
  uniformReleasesPanel?: React.ReactNode
  /** Server-rendered panel for the 201 Files tab (set when `?tab=documents`). */
  documentsPanel?: React.ReactNode
  /** Server-rendered panel for the AWOL tab (set when `?tab=awol-cases`). */
  awolPanel?: React.ReactNode
  /** Server-rendered panel for the Accessibility tab (set when `?tab=accessibility`). */
  accessibilityPanel?: React.ReactNode
  /** Server-rendered panel for the Offenses & Warnings tab (set when `?tab=offenses`). */
  offensesPanel?: React.ReactNode
  /** Head-SA chip data for the header (null / omitted = not a head SA, or the lookup failed). */
  headChip?: HeadChipInfo | null
  /** Number of acknowledged discipline-case RBTDs in the past 12 months. Only shown when > 0. */
  disciplineCases12mo?: number
  /** The 12-month discipline count read failed (0 alone means "no cases"). */
  disciplineCases12moFailed?: boolean
  /** Employment episodes for the timeline UI (loaded server-side from
   *  `employee_employment_episodes`, joined across person_group_id).
   *  null = the read failed (the timeline says so). */
  episodes?: EpisodeWithContext[] | null
  /** Promote/demote events from `employee_classification_changes`, newest first. */
  reclassifications?: ReclassificationEntry[]
  /** The role changes read failed: the history card says so. */
  reclassificationsFailed?: boolean
  /** Server-rendered position history for the supervisor tab; null without the right to view it. */
  positionHistory?: React.ReactNode
  /** The orders that name this employee (server-rendered), on the Supervisor tab. */
  promotionOrders?: React.ReactNode
  /** Prior (outside-EW) employment rows for the Employment-tab card. Guard-only;
   *  empty for non-guards. */
  priorEmployment?: PriorEmploymentRow[] | null
  /** Service-milestone award rows (experience_milestone_awards) for the
   *  Employment-tab "Service Awards" card. Guard-only; empty for non-guards. */
  serviceAwards?: ServiceAwardRow[]
  /** True when the viewer can edit the human-resources section — shows the
   *  card's Add/Edit link into the edit form. */
  canEditHr?: boolean
  /** True when the viewer can edit the DEPLOYMENT section — lets the header status pill open the movement form
   *  (adminSubmitMovement gates on requireSectionEdit('deployment')); false renders it as a plain pill. */
  canFileMovement?: boolean
  /** True when the viewer is a super admin (the link toast then offers Grant admin access for a head-office account). */
  isSuperAdmin?: boolean
  /** True when the viewer can edit the TRAINING section. Separate key because
   *  the "Invite to training" shortcut calls sendTrainingInvite, which gates on
   *  requireSectionEdit('training') — the key follows the action's own gate,
   *  not the page (the #890 ruling). Defaults false so it fails closed. */
  canEditTraining?: boolean
  /** True when the viewer can also edit CLIENTS: Change role may then add a detachment slot (changeEmployeeRole's second gate). */
  canAddSlot?: boolean
  /** Interval-merged EW/outside experience years for the header chip.
   *  Null = hidden (unknown band or non-guard). */
  headerExperience?: { ewYears: number; outsideYears: number } | null
  /** One-way travel grade letter + deep link for the header chip. Null =
   *  hidden (no grade resolvable — no claim and no coordinate pair). */
  headerTravelGrade?: { grade: string; href: string; title: string } | null
  /** Auth account(s) that can sign in as this employee (reverse of the link
   *  resolved on the Manage Users page). Empty when no account is linked. */
  linkedAccounts?: LinkedAccount[]
  /** Sign-ups that claim this employee's guard code but aren't linked yet. */
  claimCandidates?: ClaimCandidate[]
  /** Open arrival obligation for this guard, if any. Display-only. */
  arrivalOverlay?: ArrivalOverlay | null
  /** Training onboarding status for this employee, read from
   *  `v_training_required_complete`. Null = not enrolled; undefined = prop
   *  not passed (renders nothing). */
  /** Training enrollments read from `v_training_required_complete` — ONE PER
   *  ENROLLMENT (a client-track guard has two). Empty = not enrolled. */
  trainings?: TrainingEnrollmentSummary[]
  /** The enrollment read failed: the Training tab shows an alert, never "Not enrolled". */
  trainingFailed?: boolean
  /** Per-guard recurring re-certification summary (latest cert date + due
   *  state). Null/omitted = no completed module cycles → chip hidden. */
  recert?: EmployeeRecertSummary | null
  /** Per-module current-cycle certifications for the dated mini-section under
   *  the recert chip. Empty = section hidden. Plain data (RSC-safe). */
  certifications?: GuardCertificationRow[]
  curriculumCerts?: { curriculumId: string; name: string; completedAt: string }[]
}) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const { readParams, writeParams, hrefWith } = useUrlParams()
  const [, startTransition] = useTransition()
  // Guard Profiling's experience / previous-agencies rows point at the
  // Employment tab, which is pure client state (not a ServerTabSlug), so the
  // href is built by hand — same idiom as ProfileHeaderCard's experience chip,
  // down to the #previous-employment anchor.
  const employmentTabHref = hrefWith((sp) => {
    for (const k of TAB_SCOPED_PARAMS) sp.delete(k)
    sp.set('tab', 'Employment')
  }) + '#previous-employment'
  const [activeTab, setActiveTab] = useState<string>(
    () => normalizeTabParam(initialTab) ?? 'Overview',
  )
  // Re-sync when the URL changes (e.g. back/forward navigation). The
  // `?tab=` param is the source of truth for the server-loaded tabs; for
  // pure client-state tabs we still want browser-history navigation to
  // restore the right tab.
  useEffect(() => {
    const fromUrl = normalizeTabParam(searchParams.get('tab'))
    if (fromUrl && fromUrl !== activeTab) setActiveTab(fromUrl)
    // We intentionally don't depend on activeTab — only react to URL flips.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams])

  // Header experience chip deep-link: once the Employment tab is active,
  // scroll to the Previous Employment card if the URL hash asks for it.
  // searchParams is a dep so a chip click while the tab is ALREADY active
  // (activeTab unchanged, but the click pushes a new URL so the searchParams
  // identity flips) re-fires the scroll. Effect only reads/scrolls — no state
  // writes — so extra runs can't loop.
  useEffect(() => {
    if (activeTab !== 'Employment') return
    if (typeof window === 'undefined' || window.location.hash !== '#previous-employment') return
    // Defer one tick so the tab content is mounted before we scroll.
    const t = setTimeout(() => {
      document.getElementById('previous-employment')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }, 50)
    return () => clearTimeout(t)
  }, [activeTab, searchParams])
  // Set once the Overview's Edit history panel has served a #edit-history arrival; the panel remounts with the tab, this component does not.
  const editHistoryServed = useRef(false)
  const emp = employee
  const address = [emp.street, emp.barangay, emp.city, emp.province].filter(Boolean).join(', ')
  const [fileRequestOpen, setFileRequestOpen] = useState(false)
  const fileRequestFocus = useDrawerFocus()
  const [inviteOpen, setInviteOpen] = useState(false)
  // ?changeRole=1 (the edit form's Position hint) opens the dialog straight away.
  const [changeRoleOpen, setChangeRoleOpen] = useState(() => canEditHr && searchParams.get('changeRole') === '1')
  // Every active employee type uses the same supervisor_profiles row for
  // license / allowance / training. Only screening is
  // supervisor/SA-specific (handled inside SupervisorProfileTab via the
  // `showScreening` prop). The tab label is swapped per type in tabLabel().
  const showSupervisorProfile =
    emp.employee_type === 'supervisor' ||
    emp.employee_type === 'sa' ||
    emp.employee_type === 'guard'
  // File request needs a TRUE current assignment (owner decision — never
  // re-enable via the effective/episode detachment for terminal employees).
  const isTerminal = (EMPLOYEE_INACTIVE_STATUSES as readonly string[]).includes(emp.status ?? '')
  const canFileRequest = Boolean(emp.detachment_id) && !isTerminal
  const effDetId = effectiveDetachmentId ?? emp.detachment_id ?? null
  const visibleTabs = TABS.filter((t) => !SUPERVISOR_ONLY_TABS.has(t) || showSupervisorProfile)

  return (
    <div>
      <BreadcrumbName value={emp.id} label={emp.full_name} />

      {/* Page label + persistent employee search */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-3 mb-4 border-b">
        <h2 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
          Employee Profile
        </h2>
        <EmployeeSearchBar currentId={emp.id} />
      </div>

      <LicenceOffDutyBanner status={emp.status} licenceExpiryDate={emp.license_expiry_date ?? null} today={today} renewalInReview={licenceInReview} />

      {/* Unified header card + cross-section shortcut bar. */}
      <div className="mb-4">
        <ProfileHeaderCard
          id={emp.id}
          fullName={emp.full_name ?? ''}
          guardCode={emp.guard_code ?? null}
          prevCodes={resolvePrevCodeEndDates(emp.previous_guard_codes, employmentHistory as { guard_code: string | null; end_date: string | null }[])}
          status={emp.status}
          noticeSequence={emp.awol_notice_sequence ?? null}
          letterReturned={awolLetterReturned ?? false}
          rehiredAfterAwol={rehiredAfterAwol ?? false}
          rehireChipHref={rehireChipHref ?? null}
          boomerangReturn={boomerangReturn ?? null}
          photoUrl={emp.photo_url ?? null}
          position={emp.position ?? null}
          detachmentId={effDetId}
          detachmentName={detachmentName}
          startDate={emp.start_date ?? null}
          contactNumber={emp.contact_number ?? null}
          fullAddress={address}
          lastAction={lastAction}
          lastEdit={lastEdit}
          currentAoMovementId={currentAoMovementId}
          coachingHref={emp.employee_type === 'guard' ? coachingHref : null}
          ciCoachingHref={emp.employee_type === 'sa' ? ciCoachingHref : null}
          disciplineCases12mo={disciplineCases12mo}
          arrivalOverlay={arrivalOverlay}
          experience={headerExperience}
          travelGrade={headerTravelGrade}
          medical={profileFacts.medical}
          headClientNames={headChip?.clientNames}
          headInactive={headChip?.inactive}
          canFileMovement={canFileMovement}
          nowMs={nowMs}
        />
        {/* The header hides the discipline chip at 0 and the last-action line when null, so a failed read must say so itself. */}
        {(lastActionFailed || disciplineCases12moFailed) && (
          <div className="mt-2">
            <LoadFailedAlert what={lastActionFailed && disciplineCases12moFailed ? 'the last action and discipline count' : lastActionFailed ? 'the last action' : 'the discipline count'} />
          </div>
        )}
        <ActionShortcutBar
          shortcuts={[
            {
              label: 'Issue discipline',
              href: buildServerTabHref(pathname, searchParams, 'discipline-information', { issue: '1' }),
              icon: AlertTriangle,
              // Mirrors issueDisciplineRecord's own requireSectionEdit('human-resources')
              // gate (discipline-information/actions.ts) — without it a read-only
              // admin reaches a form that always fails on submit.
              disabledReason: canEditHr ? undefined : 'Read-only access for your classification',
            },
            {
              label: 'File request',
              onClick: () => {
                fileRequestFocus.captureTrigger()
                setFileRequestOpen(true)
              },
              icon: FilePlus,
              disabledReason: canFileRequest ? undefined : 'No active detachment assigned',
            },
            {
              label: 'Tag as non-conforming',
              href: `/dashboard/admin/non-conforming-tags/new?employee=${emp.id}`,
              icon: Flag,
              // Same gate as "Issue discipline" above — createNonConformingTag
              // pairs requireSectionEdit('human-resources'), and the target page
              // now redirects a read-only classification.
              disabledReason: canEditHr ? undefined : 'Read-only access for your classification',
            },
            {
              label: 'Invite to training',
              onClick: () => setInviteOpen(true),
              icon: GraduationCap,
              // sendTrainingInvite gates on requireSectionEdit('training') AND
              // isAdmin — without this a training-restricted admin reaches the
              // dialog and only finds out on Send.
              disabledReason: canEditTraining ? undefined : 'Read-only access for your classification',
            },
            {
              label: 'Change role',
              onClick: () => setChangeRoleOpen(true),
              icon: UserCog,
              // changeEmployeeRole gates on requireSectionEdit('human-resources'), same as canEditHr.
              disabledReason: !canEditHr
                ? 'Read-only access for your classification'
                : ROLE_CHANGE_TYPES.has(emp.employee_type as string) ? undefined : 'Only guard, supervisor and Security Assistant records can change role',
            },
            {
              label: 'View roster',
              href: rosterHref,
              variant: 'ghost',
              icon: ClipboardList,
              disabledReason: rosterHref ? undefined : 'No active detachment assigned',
              group: 'navigate',
            },
            {
              label: 'View on detachment',
              href: effDetId
                ? `/dashboard/admin/clients/detachments/${effDetId}`
                : null,
              variant: 'ghost',
              icon: ExternalLink,
              disabledReason: effDetId ? undefined : 'No active detachment assigned',
              group: 'navigate',
            },
            {
              label: 'Find placements',
              href: `/dashboard/admin/human-resources/placement-finder?employeeId=${emp.id}`,
              variant: 'ghost',
              icon: MapPin,
              group: 'navigate',
            },
            {
              label: 'Suggest better placements',
              href: `/dashboard/admin/human-resources/fit?employeeId=${emp.id}`,
              variant: 'ghost',
              icon: Target,
              group: 'navigate',
            },
          ]}
        />
      </div>

      {/* Tab Navigation. All tabs are in-place: server-data tabs push
          `?tab=<slug>` to the URL (parent server component refetches);
          everything else uses plain client state. No tab does a full
          route swap. */}
      <div className="border-b mb-4 overflow-x-auto">
        <div className="flex gap-0 min-w-max">
          {visibleTabs.map((tab) => {
            const isActive = activeTab === tab
            const tabCls = cn(
              TAP_MD,
              'px-4 py-2.5 text-sm font-medium whitespace-nowrap border-b-2 transition-colors',
              isActive
                ? 'border-green-600 text-green-700 bg-green-50'
                : 'border-transparent text-muted-foreground hover:text-foreground hover:bg-muted',
            )
            const onClick = () => {
              if (SERVER_TABS.has(tab)) {
                // Drive the URL — the server component reads `?tab=` and
                // renders the matching panel. buildServerTabHref strips
                // out stale server-tab-specific params (periodStart/end,
                // around, etc.) so the next tab gets fresh defaults.
                const href = buildServerTabHref(
                  pathname,
                  readParams(),
                  SERVER_TAB_SLUG[tab] as ServerTabSlug,
                )
                startTransition(() => {
                  router.push(href)
                })
                setActiveTab(tab)
                return
              }
              // Client-state tab: instant swap, also clear `?tab=` and any
              // server-tab-specific params (mh_year, dh_year, issue,
              // periodStart/periodEnd, around) from the URL so a refresh
              // doesn't try to re-mount a server panel for the wrong tab
              // and stale params don't accumulate or leak into the next
              // server-tab visit.
              const pending = readParams()
              if (pending.has('tab') || pending.has('mh_year') || pending.has('dh_year') || pending.has('issue') || pending.has('add')) {
                writeParams((sp) => {
                  sp.delete('tab')
                  for (const k of TAB_SCOPED_PARAMS) sp.delete(k)
                })
              }
              setActiveTab(tab)
            }
            return (
              <button key={tab} onClick={onClick} className={tabCls}>
                {tabLabel(tab, emp.employee_type)}
              </button>
            )
          })}
        </div>
      </div>

      {/* Tab Content */}
      {activeTab === 'Overview' && <EditHistoryServedContext.Provider value={editHistoryServed}><OverviewTab emp={emp} detachmentName={detachmentName} employmentHistory={employmentHistory} episodes={episodes} lastReport={lastReport} nonConformingTags={nonConformingTags} nonConformingTagsFailed={nonConformingTagsFailed} disciplineSummary={disciplineSummary} profileFacts={profileFacts} tabHref={(slug) => buildServerTabHref(pathname, searchParams, slug)} linkedAccounts={linkedAccounts} claimCandidates={claimCandidates} canEditHr={canEditHr} isSuperAdmin={isSuperAdmin} editHistoryPanel={editHistoryPanel} today={today} nowMs={nowMs} /></EditHistoryServedContext.Provider>}
      {activeTab === 'Guard Profiling' && <GuardProfilingTab emp={emp} detachmentName={detachmentName} disciplineSummary={disciplineSummary} profileFacts={profileFacts} priorEmployment={priorEmployment} headerExperience={headerExperience} tabHref={(slug) => buildServerTabHref(pathname, searchParams, slug)} employmentHref={employmentTabHref} today={today} />}
      {activeTab === 'Detailed History per Employment' && <DetailedHistoryTab emp={emp} profileFacts={profileFacts} tabHref={(slug) => buildServerTabHref(pathname, searchParams, slug)} today={today} />}
      {activeTab === 'Personal' && <PersonalTab emp={emp} dependents={dependents} contacts={contacts} dependentsFailed={dependentsFailed} contactsFailed={contactsFailed} today={today} />}
      {activeTab === 'Employment' && (
        <EmploymentTab
          emp={emp}
          episodes={episodes}
          reclassifications={reclassifications}
          reclassificationsFailed={reclassificationsFailed}
          priorEmployment={priorEmployment}
          serviceAwards={serviceAwards}
          canEditHr={canEditHr}
          today={today}
        />
      )}
      {activeTab === 'Supervisor Profile' && showSupervisorProfile && (
        <div className="space-y-4">
          {canEditHr && (emp.employee_type === 'supervisor' || emp.employee_type === 'sa') && (
            <div className="flex justify-end">
              {/* canEditHr mirrors changeEmployeeRole's own
                  requireSectionEdit('human-resources') gate (lib/employees/reclassify.ts). */}
              <Button type="button" variant="ghost" size="sm" className={cn(TAP_MD, 'text-amber-700 hover:text-amber-800')} onClick={() => setChangeRoleOpen(true)}>
                Change role
              </Button>
            </div>
          )}
          <SupervisorProfileTab
            employeeId={emp.id}
            licenseExpiryDate={(emp.license_expiry_date as string | null) ?? null}
            profile={supervisorProfile}
            licenseRecord={supervisorLicenseRecord}
            sites={supervisorSites}
            trainings={supervisorTrainings}
            auditTimeline={supervisorAuditTimeline}
            allowanceSummary={supervisorAllowanceSummary}
            showScreening={emp.employee_type === 'supervisor' || emp.employee_type === 'sa'}
            complianceStats={supervisorComplianceStats}
            readFailed={supervisorReadFailed}
            sitesFailed={supervisorSitesFailed}
            canEdit={canEditHr}
            today={today}
          />
          {positionHistory}
          {promotionOrders}
        </div>
      )}
      {activeTab === 'Training' && (
        <TrainingTab
          trainings={trainings}
          trainingFailed={trainingFailed}
          recert={recert}
          certifications={certifications}
          curriculumCerts={curriculumCerts}
          employeeId={emp.id}
          // Guard code is the dashboard's search field; fall back to the name
          // for the handful of records without a code.
          dashboardSearchToken={emp.guard_code || emp.full_name || null}
          enrollmentSyncedAt={emp.training_enrollment_synced_at ?? null}
          // Same reachability rule the sweep and the sync use: ANY linked auth
          // user counts, not just the primary employees.user_id slot.
          hasAccount={linkedAccounts.length > 0}
        />
      )}
      {activeTab === 'Movement History' && (movementHistoryPanel ?? <PanelLoading name="Movement History" />)}
      {activeTab === 'Site History' && (siteHistoryPanel ?? <PanelLoading name="Site History" />)}
      {activeTab === 'Duty History' && (dutyHistoryPanel ?? <PanelLoading name="Duty History" />)}
      {/* Deviations + Duty Pattern panels are rendered by the parent server
          component and passed as props. They're populated only when their
          tab is active in the URL `?tab=` param. If the user clicks the tab
          and the panel hasn't loaded yet (URL transition in flight), we show
          a lightweight loading message rather than nothing. */}
      {activeTab === 'Duty Pattern' && (dutyPatternPanel ?? <PanelLoading name="Duty Pattern" />)}
      {activeTab === 'Deviations' && (deviationsPanel ?? <PanelLoading name="Deviations" />)}
      {activeTab === 'Work Experience' && (workExperiencePanel ?? <PanelLoading name="Work Experience" />)}
      {activeTab === 'Appraisals' && (appraisalsPanel ?? <PanelLoading name="Appraisals" />)}
      {activeTab === 'Background Investigation' && (backgroundInvestigationPanel ?? <PanelLoading name="Background Investigation" />)}
      {activeTab === 'Uniform Releases' && (uniformReleasesPanel ?? <PanelLoading name="Uniform Releases" />)}
      {activeTab === 'Discipline Information' && (disciplinePanel ?? <PanelLoading name="Discipline Information" />)}
      {activeTab === 'Offenses & Warnings' && (offensesPanel ?? <PanelLoading name="Offenses & Warnings" />)}
      {activeTab === '201 Files' && (documentsPanel ?? <PanelLoading name="201 Files" />)}
      {activeTab === 'AWOL' && (awolPanel ?? <PanelLoading name="AWOL" />)}
      {activeTab === 'Accessibility' && (accessibilityPanel ?? <PanelLoading name="Accessibility" />)}
      {activeTab === 'Memorandums' && <PlaceholderTab name="Memorandums" />}
      {activeTab === 'Other' && <PlaceholderTab name="Other records" />}

      {canFileRequest && emp.detachment_id && userId && (
        <FileRequestShortcut
          open={fileRequestOpen}
          onClose={() => setFileRequestOpen(false)}
          guardId={emp.id}
          guardName={emp.full_name ?? ''}
          guardCode={emp.guard_code ?? ''}
          detachmentId={emp.detachment_id}
          detachmentLabel={detachmentName ?? ''}
          triggerRef={fileRequestFocus.triggerRef}
          userId={userId}
        />
      )}
      <ChangeRoleDialog
        open={changeRoleOpen}
        onOpenChange={setChangeRoleOpen}
        employeeId={emp.id}
        employeeName={emp.full_name ?? 'this employee'}
        canAddSlot={canAddSlot}
        employeeType={(emp.employee_type as string) ?? 'guard'}
        status={(emp.status as string | null) ?? null}
        accounts={linkedAccounts.map((a) => ({ id: a.id, email: a.email, status: a.status, isPrimary: a.isPrimary }))}
      />
      <InviteToTrainingDialog
        open={inviteOpen}
        onOpenChange={setInviteOpen}
        employeeId={emp.id}
        employeeName={emp.full_name ?? 'this guard'}
        defaultEmail={emp.email ?? null}
      />
    </div>
  )
}

function PanelLoading({ name }: { name: string }) {
  return (
    <div className="bg-white rounded-lg border border-gray-200 p-6 text-sm text-gray-400">
      Loading {name}…
    </div>
  )
}
