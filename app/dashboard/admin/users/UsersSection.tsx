'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import type { Profile, UserRole } from '@/types/auth'
import { ROLES, getRoleLabel, getRoleColor, isPrivilegedProfile } from '@/lib/roles'
import { classificationLabel } from '@/lib/admin-rbac/sections'
import { isDepartmentlessAdmin } from '@/app/dashboard/admin/settings/admin-classifications/actions-pure'
import { toCsv } from '@/lib/csv'
import { buildFullName, employeeStatusText } from '@/lib/employees'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { download } from '@/lib/share-or-download'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import UserActions from './UserActions'
import { StatusChip } from '@/components/ui/status-chip'
import InlineLinkMatch, { type LinkMatch } from './InlineLinkMatch'
import { employeeProfileHref } from './LinkAccountConfirmDialog'
import CopyButton from './CopyButton'
import BulkActionBar from './BulkActionBar'
import { TAP_MD, TAP_SELECT_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import TableToolbar from './TableToolbar'
import TablePager from './TablePager'
import { pageOfRow } from './focus-row'
import { useLinkedRows } from './LinkedRows'
import LinkQueue, { type QueueItem } from './LinkQueue'
import { linkReason, type LinkReason } from './match-compare'
import TableShell, { TH, TD, MOBILE_CARD, PIN_HEAD, PIN_CELL, PIN_BG } from './TableShell'

/** The linked employee as sent to the browser: only what the rows and the Manage sheet read. */
export type LinkedEmployee = {
  id: string
  guard_code: string | null
  full_name: string | null
  employee_type: string
  /** employees.status (raw key; label via STATUS_LABELS). */
  status: string | null
  /** Name of the employee's detachment, null when none. */
  detachment_name: string | null
}

/** The account columns the page and these components read; the page selects no more. */
export type UserRowProfile = Pick<Profile,
  'id' | 'email' | 'full_name' | 'roles' | 'status' | 'created_at' | 'guard_code_input' | 'first_name' | 'middle_name' | 'last_name' | 'suffix' | 'contact_number' | 'profile_form_submitted_at' | 'office_staff_claim' | 'admin_classifications'>

export type Row = {
  profile: UserRowProfile
  linked: LinkedEmployee | null
  /** EVERY employee this login is linked to (primary or alias): the edit-history links in the Manage sheet. `linked` keeps one. */
  linkedEmployees?: Array<{ id: string; name: string | null }>
  displayLast: string
  displayFirst: string
  displayGuardCode: string | null
  displayContact: string | null
  lastActivity: string | null
  lastSeen: string | null
}

// 'attention' is the initial state for the Unlinked (claimedGroup) table only —
// it has no visible header; clicking any column switches away from it.
type SortKey = 'email' | 'guard_code' | 'guard_name' | 'contact' | 'date_joined' | 'last_activity' | 'attention'

interface UsersSectionProps {
  title: string
  rows: Row[]
  empty: string
  /** One plain line under the toolbar saying what to do with these accounts next. */
  nextStep?: string
  isSuperAdmin: boolean
  /** The viewer can open the HR employee profile: only then does the link toast offer "Open employee" (the destination redirects anyone else to the dashboard). */
  canOpenEmployees?: boolean
  /** Anchor id for the mobile jump bar; sets the section's scroll target. */
  anchorId?: string
  // When true, group Guard code / Match / Guard name / Contact number under
  // a "Claimed" header — used by the Unlinked accounts table where those
  // values are unverified user claims, not authoritative employee data.
  claimedGroup?: boolean
  // Lookup of claimed guard_code (lowercase trimmed) → matched employee.
  // Renders the Match column as a hyperlink for one-click linkage.
  matchByGuardCode?: Record<string, LinkMatch>
  // Pending-profile table only: possible match BY NAME, keyed by profile id (the sign-up form was never filled in, so there is no guard code to match on).
  matchByName?: Record<string, LinkMatch>
  // True when the by-name lookup failed (not "no match"): Pending rows with a Google name say so and offer a retry.
  nameMatchesUnavailable?: boolean
  // True when the possible-match lookup failed (not "no match"): rows with a claimed code say so and offer a retry.
  matchesUnavailable?: boolean
  // When set, badge pending signups whose account is older than N days as
  // "stale" next to the joined date (desktop + mobile).
  stalePendingAfterDays?: number
  // Server render time (ms epoch), threaded so relative-time labels are
  // identical across SSR + hydration. See relTime().
  now: number
  // Enables multi-select + a bulk-action bar for this section. The action is
  // fixed per section: 'delete' for Pending/Unlinked, 'assign-role' for
  // Admin/Linked. Omitted → no selection UI.
  bulkAction?: 'delete' | 'assign-role'
  // When true (and the viewer is the owner), the bulk bar also offers
  // "Make admin". Set on non-admin sections only.
  canPromote?: boolean
  // A login the page was opened for (?login=, from the "needs linking" notice): shown on its page of the table with a ring, like a '#section/id' link.
  focusProfileId?: string | null
  // A fixed note shown inside the section, under its anchor, so a link to the section lands next to it.
  notice?: string | null
  /** The not-yet-linked sections: a row just linked leaves at once (LinkedRows). */
  hideLinked?: boolean
}

// Explicit locale — `undefined` resolves to the runtime's locale, which
// differs between the server and the device and can fail hydration (#418).
function formatJoined(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'Asia/Manila',
  })
}

// Relative-time label computed purely from Date math (hydration-safe — does
// NOT call toLocale* on the timestamp, which would format in the runtime zone
// and diverge server vs client). `now` is threaded from the server (page
// render time) rather than read via Date.now() here, so the SSR pass and the
// client hydration pass compute the SAME label — otherwise a row near a day
// boundary could render "today" server-side and "1d ago" client-side →
// hydration mismatch. Returns 'Never' for null.
function relTime(iso: string | null, now: number): string {
  if (!iso) return 'Never'
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return 'Never'
  const ms = now - t
  const day = 86_400_000
  if (ms < day) return 'today'
  const days = Math.floor(ms / day)
  if (days < 7) return `${days}d ago`
  if (days < 30) return `${Math.floor(days / 7)}w ago`
  if (days < 365) return `${Math.floor(days / 30)}mo ago`
  return `${Math.floor(days / 365)}y ago`
}

// Whole days elapsed since an ISO timestamp (pure Date math; `now` threaded
// from the server for the same hydration-stability reason as relTime).
function daysSince(iso: string | null, now: number): number {
  if (!iso) return 0
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return 0
  return Math.floor((now - t) / 86_400_000)
}

// The possible match for a typed guard code. The map is a plain object keyed by free text, so only OWN keys count: "constructor" or
// "__proto__" must not resolve to Object.prototype members.
function lookupMatch(map: Record<string, LinkMatch> | undefined, guardCode: string | null | undefined): LinkMatch | undefined {
  const k = (guardCode ?? '').trim().toLowerCase()
  return k && map && Object.hasOwn(map, k) ? map[k] : undefined
}

// The name this sign-up typed, in the employee record's canonical "Last, First M. Suffix" form so the panel compares like with like.
function typedNameOf(r: Row): string {
  return buildFullName({ first_name: r.displayFirst, middle_name: r.profile.middle_name, last_name: r.displayLast, suffix: r.profile.suffix })
    || [r.displayFirst, r.displayLast].filter(Boolean).join(' ')
}

// The name fields this sign-up typed, for comparing with the employee record.
function typedPartsOf(r: Row) {
  return { first_name: r.displayFirst, middle_name: r.profile.middle_name, last_name: r.displayLast, suffix: r.profile.suffix }
}

const REASON_CHIP: Record<LinkReason, { tone: 'info' | 'warning' | 'danger'; text: string }> = {
  supervisor_or_sa: { tone: 'info', text: 'Supervisor or SA' },
  has_login: { tone: 'warning', text: 'Already has a login' },
  name_differs: { tone: 'warning', text: 'Name differs' },
  code_not_found: { tone: 'warning', text: 'Code not found' },
  has_left: { tone: 'danger', text: 'Has left' },
}

// Why this account is waiting for an admin: one chip at most.
function ReasonChip({ reason }: { reason: LinkReason | null }) {
  if (!reason) return null
  return <StatusChip tone={REASON_CHIP[reason].tone} icon="attention" className="self-start">{REASON_CHIP[reason].text}</StatusChip>
}

// An employee's status ("On Duty", "Resigned"…); "—" when there is none (e.g. the login isn't linked).
export function employeeStatusLabel(status: string | null | undefined): string {
  if (!status) return '—'
  return employeeStatusText(status)
}

// The login's own state (profiles.status), in the words admins use.
const ACCOUNT_STATUS: Record<string, { label: string; tone: string }> = {
  active: { label: 'Active', tone: 'bg-green-50 text-green-700 border-green-200' },
  pending: { label: 'Pending', tone: 'bg-amber-50 text-amber-700 border-amber-200' },
  inactive: { label: 'Deactivated', tone: 'bg-gray-100 text-gray-600 border-gray-300' },
  rejected: { label: 'Rejected', tone: 'bg-red-50 text-red-700 border-red-200' },
}
export function accountStatusLabel(status: string | null | undefined): string {
  return (status && ACCOUNT_STATUS[status]?.label) || status || '—'
}
export function AccountStatusChip({ status }: { status: string | null | undefined }) {
  const tone = (status && ACCOUNT_STATUS[status]?.tone) || 'bg-gray-100 text-gray-600 border-gray-300'
  return (
    <span className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-xs ${tone}`}>
      {accountStatusLabel(status)}
    </span>
  )
}

// A Pending-profile account has typed nothing yet, but its Google account has a name (profiles.full_name): shown marked "name on the account", never as typed (handle_new_user copies full_name for every sign-in provider, so it is not Google's alone).
function googleNameOf(r: Row): string | null {
  if (r.linked || r.profile.profile_form_submitted_at || r.displayFirst || r.displayLast) return null
  return r.profile.full_name?.trim() || null
}

function GoogleName({ name }: { name: string }) {
  return (
    <span title="The name on their account (not typed by them on the sign-up form, which they have not filled in yet).">
      {name} <span className="text-xs font-normal text-muted-foreground">name on the account</span>
    </span>
  )
}

// An office-staff sign-up has no guard code: the badge stands in for it (and an admin grants access; nothing is automatic).
function OfficeStaffBadge() {
  return (
    <span title="Said they are head-office staff with no guard code. Grant admin access in Manage if that is right.">
      <StatusChip tone="info">Office staff</StatusChip>
    </span>
  )
}

function nameCell(last: string, first: string): string {
  if (!last && !first) return '—'
  if (!last) return first
  if (!first) return last
  return `${last}, ${first}`
}

function compareStrs(a: string | null, b: string | null): number {
  const av = (a ?? '').toLowerCase()
  const bv = (b ?? '').toLowerCase()
  if (av && !bv) return -1
  if (!av && bv) return 1
  return av.localeCompare(bv)
}

function sortRows(rows: Row[], key: SortKey, dir: 'asc' | 'desc'): Row[] {
  const sorted = [...rows].sort((a, b) => {
    let cmp = 0
    switch (key) {
      case 'email':
        cmp = compareStrs(a.profile.email, b.profile.email)
        break
      case 'guard_code':
        cmp = compareStrs(a.displayGuardCode, b.displayGuardCode)
        break
      case 'guard_name':
        // A Pending row shows the account's own name when it typed none (googleNameOf): that is the key the column displays.
        cmp = compareStrs(a.displayLast || googleNameOf(a), b.displayLast || googleNameOf(b))
        if (cmp === 0) cmp = compareStrs(a.displayFirst, b.displayFirst)
        break
      case 'contact':
        cmp = compareStrs(a.displayContact, b.displayContact)
        break
      case 'date_joined':
        cmp = a.profile.created_at.localeCompare(b.profile.created_at)
        break
      case 'last_activity': {
        // NULLS LAST in BOTH directions — return directly so nulls bypass the
        // dir-negation below (otherwise desc would flip them to the top).
        const at = a.lastActivity ? Date.parse(a.lastActivity) : null
        const bt = b.lastActivity ? Date.parse(b.lastActivity) : null
        if (at === null && bt === null) return 0
        if (at === null) return 1
        if (bt === null) return -1
        cmp = at - bt
        break
      }
    }
    return dir === 'asc' ? cmp : -cmp
  })
  return sorted
}

function SortButton({
  label,
  ariaLabel,
  active,
  dir,
  onClick,
}: {
  label: string
  ariaLabel?: string
  active: boolean
  dir: 'asc' | 'desc'
  onClick: () => void
}) {
  return (
    // `TAP_MD` is INERT: the <th> that holds this is only ever rendered inside the static
    // `hidden md:block` desktop <table> — all four UsersSection call sites in
    // page.tsx run this same body — and the phone gets the stacked UserCard
    // list instead. So below `md` there is no button to size, and from `md`
    // up it reverts. The button is already `inline-flex`, so the min-height
    // binds as-is. Constant rather than a desktop-only opt-out marker: that claim
    // has shipped FALSE twice (#1004, #1009) — see RankedSection.tsx's
    // SortHeader. Note this is the button, NOT the <th>: a min-height does
    // not reach a table cell at all (that is what TAP_CELL_MD is for).
    <button
      type="button"
      onClick={onClick}
      aria-label={ariaLabel && active ? `${ariaLabel}, ${dir === 'asc' ? 'ascending' : 'descending'}` : ariaLabel}
      className={cn(TAP_MD, `inline-flex items-center gap-1 hover:text-gray-700 ${active ? 'text-gray-900' : ''}`)}
    >
      {label}
      <span className="text-[10px] opacity-70">
        {active ? (dir === 'asc' ? '▲' : '▼') : '↕'}
      </span>
    </button>
  )
}

function SortHeader({
  label,
  active,
  dir,
  onClick,
  className = '',
  extra,
}: {
  label: string
  active: boolean
  dir: 'asc' | 'desc'
  onClick: () => void
  /** Extra classes on the <th> — used to tint the "Claimed" group amber. */
  className?: string
  /** Secondary sorts offered under the main one in the same header (the combined "Typed at sign-up" column). */
  extra?: { label: string; ariaLabel: string; active: boolean; onClick: () => void }[]
}) {
  return (
    <th className={`${TH} ${className}`}>
      <SortButton label={label} active={active} dir={dir} onClick={onClick} />
      {extra && (
        <div className="flex gap-3 font-normal normal-case">
          {extra.map((x) => (
            <SortButton key={x.label} label={x.label} ariaLabel={x.ariaLabel} active={x.active} dir={dir} onClick={x.onClick} />
          ))}
        </div>
      )}
    </th>
  )
}

function RoleChips({ roles }: { roles: UserRole[] }) {
  if (!roles?.length) return <span className="text-xs text-gray-400">—</span>
  return (
    <div className="flex flex-wrap gap-1">
      {roles.map((r) => (
        <span
          key={r}
          className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${getRoleColor(r)}`}
        >
          {getRoleLabel(r)}
        </span>
      ))}
    </div>
  )
}

// Department (classification) badges for admin accounts. Empty for everyone
// else → renders nothing, so it's safe to drop under RoleChips in every table.
// A plain Admin with NO department gets a warning chip instead: canViewSection
// / canEditSection loop over zero classifications, so the account can open
// and edit no classified admin section.
export function ClassificationChips({ roles, classifications }: { roles: readonly string[]; classifications?: string[] | null }) {
  const cls = classifications ?? []
  if (isDepartmentlessAdmin(roles, cls)) {
    return (
      <div className="mt-1">
        <span
          title="No department: this admin can't open or edit any admin section. Open Admin access to pick one."
          className="text-[10px] px-1.5 py-0.5 rounded-full border border-amber-300 bg-amber-50 text-amber-800 font-medium"
        >
          No department · view-only
        </span>
      </div>
    )
  }
  if (cls.length === 0) return null
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {cls.map((c) => (
        <span
          key={c}
          className="text-[10px] px-1.5 py-0.5 rounded-full border border-slate-200 bg-slate-100 text-slate-600"
        >
          {classificationLabel(c)}
        </span>
      ))}
    </div>
  )
}

// The match lookup failed: say so (a failed read is not "no employee with this code") and re-read through the safe-refresh helper.
function MatchesUnavailable({ label = 'Matches unavailable' }: { label?: string }) {
  const safeRefresh = useSafeRefresh()
  return (
    <span className="text-amber-700">
      {label}
      <button type="button" onClick={() => { void safeRefresh() }} className={cn(TAP_MD, 'ml-2 text-xs font-medium text-blue-700 underline hover:text-blue-900')}>
        Retry
      </button>
    </span>
  )
}

// The reasons an office-staff hint's employee is not linkable as it stands, for the amber line: left the company, already has a login, has other employees with a similar name.
function officeHintReason(m: LinkMatch): string {
  const others = m.namesake_count ?? 0
  const parts = [
    isPermanentOutStatus(m.status) ? employeeStatusLabel(m.status) : null,
    (m.linked_login_count ?? 0) > 0 ? 'already has a login' : null,
    others > 0 ? (others === 1 ? '1 other employee has a similar name' : `${others} other employees have a similar name`) : null,
  ].filter(Boolean)
  return parts.length ? ` (${parts.join(' · ')})` : ''
}

// An Unlinked office-staff row (no guard code): the typed name is looked up against all employees, also those who already have a login or have left. One match = a HINT in case the box was ticked by mistake:
// no Link button, nothing granted. No match = the plain office text; a failed lookup says so (a failed read is not "no match").
function OfficeStaffCell({ row, nameMatch, nameMatchesUnavailable, canOpenEmployees }: { row: Row; nameMatch?: LinkMatch; nameMatchesUnavailable: boolean; canOpenEmployees: boolean }) {
  if (nameMatch) {
    return (
      <span className="flex flex-col items-start" title={`They ticked 'I work at the head office', but the name they typed fits this employee (who may already have a login or have left). ${(nameMatch.namesake_count ?? 0) > 0 ? 'Another employee has a similar name. ' : ''}Check before doing anything: nothing is linked or granted from here.`}>
        <span className="text-amber-700">Office staff? Name matches {nameMatch.guard_code ? <>guard <span className="font-mono">{nameMatch.guard_code}</span></> : 'an employee'}{officeHintReason(nameMatch)}</span>
        {canOpenEmployees ? (
          <Link href={employeeProfileHref(nameMatch.id)} className={cn(TAP_MD, 'inline-flex items-center font-medium text-foreground hover:underline')}>{nameMatch.full_name}</Link>
        ) : (
          <span className="font-medium text-foreground">{nameMatch.full_name}</span>
        )}
      </span>
    )
  }
  if (nameMatchesUnavailable && row.displayFirst && row.displayLast) {
    return (
      <span className="flex flex-col items-start">
        <span className="text-muted-foreground">Office staff — no guard code</span>
        <MatchesUnavailable label="Name check unavailable" />
      </span>
    )
  }
  return <span className="text-muted-foreground">Office staff — no guard code</span>
}

export default function UsersSection({
  title,
  rows: allRows,
  empty,
  nextStep,
  isSuperAdmin,
  canOpenEmployees = false,
  anchorId,
  claimedGroup = false,
  matchByGuardCode,
  matchByName,
  nameMatchesUnavailable = false,
  matchesUnavailable = false,
  stalePendingAfterDays,
  now,
  bulkAction,
  canPromote = false,
  focusProfileId = null,
  notice = null,
  hideLinked = false,
}: UsersSectionProps) {
  const hidden = useLinkedRows()?.hidden
  const rows = useMemo(() => (hideLinked && hidden?.size ? allRows.filter((r) => !hidden.has(r.profile.id)) : allRows), [allRows, hidden, hideLinked])
  // Unlinked (claimedGroup) defaults to 'attention' so rows with a suggested
  // match float to the top; every other table defaults to guard_name asc.
  const [sortKey, setSortKey] = useState<SortKey>(claimedGroup ? 'attention' : 'guard_name')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')
  const [roleFilter, setRoleFilter] = useState<UserRole | ''>('')
  const [nameQuery, setNameQuery] = useState('')
  const [pageSize, setPageSize] = useState<number>(10)
  const [page, setPage] = useState(1)
  // Bulk-select: ids of selected rows. Cleared whenever the visible set
  // changes (filter / search / sort) so "Delete N selected" can never act on
  // rows scrolled out of view by a filter change — the destructive footgun.
  // Page-to-page persistence within the same filter is intentional.
  // Each id maps to the profile-setup stamp its row showed WHEN IT WAS TICKED (null = unsubmitted): a refresh that brings a
  // resubmission must not hand bulk Delete the newer stamp, or the database's "changed" check would pass and erase the new answers.
  const [selected, setSelected] = useState<Map<string, string | null>>(new Map())
  const clearSelection = () => setSelected(new Map())
  // A ticked account that left the section (linked, then refreshed away) is dropped for good, so it comes back unticked. Done during
  // render: a bulk action never gets a departed id, not even for one render.
  const heldIds = useMemo(() => new Set(rows.map((r) => r.profile.id)), [rows])
  if ([...selected.keys()].some((id) => !heldIds.has(id))) setSelected(new Map([...selected].filter(([id]) => heldIds.has(id))))

  // Deep link '#<anchorId>/<profileId>' (the employee profile's "Manage →"): clear the
  // filters, jump to the page holding that account and ring it. UsersTabs picks the
  // tab and scrolls the row into view once it is laid out.
  const [focusedId, setFocusedId] = useState<string | null>(null)
  // The id a pending jump is for (not focusedId: a state update to a new id may land after the commit that runs the jump).
  const jumpPending = useRef<string | null>(null)
  // Counts jumps, so asking for the same account again (a second search tap) runs one even when nothing else changed.
  const [jumpCount, setJumpCount] = useState(0)
  // The hash stays in the URL after the jump and `rows` gets a new identity on every router.refresh(), so the effect re-runs after each
  // action: apply a given hash only once, or a refresh would wipe the filters the user has since typed and jump back to the linked row.
  // An explicit hashchange (a new Manage link) always applies.
  const handledHash = useRef<string | null>(null)
  const handledFocusProp = useRef<string | null>(null)
  const scrollAfterJump = useRef<string | null>(null)
  useEffect(() => {
    function focusFromHash(explicit: boolean) {
      const hash = decodeURIComponent(window.location.hash.slice(1))
      if (!explicit && handledHash.current === hash) return
      const [section, profileId] = hash.split('/')
      if (section !== anchorId || !profileId || !rows.some((r) => r.profile.id === profileId)) return
      handledHash.current = hash
      setRoleFilter('')
      setNameQuery('')
      jumpPending.current = profileId
      setFocusedId(profileId)
      setJumpCount((n) => n + 1)
    }
    const onHashChange = () => focusFromHash(true)
    focusFromHash(false)
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [anchorId, rows])

  // Same jump for the server-read ?login= (once per value, like the hash above: a refresh must not wipe filters typed since).
  useEffect(() => {
    if (!focusProfileId || handledFocusProp.current === focusProfileId) return
    if (!rows.some((r) => r.profile.id === focusProfileId)) return
    handledFocusProp.current = focusProfileId
    setRoleFilter('')
    setNameQuery('')
    jumpPending.current = focusProfileId
    setFocusedId(focusProfileId)
    setJumpCount((n) => n + 1)
  }, [focusProfileId, rows])

  function toggleSort(key: SortKey) {
    clearSelection()
    if (key === sortKey) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortKey(key)
      setSortDir('asc')
    }
  }

  // Only operational, non-privileged-locked accounts are selectable: mirror
  // UserActions' canEdit so a regular admin can't bulk-act on an admin / super
  // admin account they couldn't edit one-by-one.
  const canSelectRow = (row: Row) =>
    !!bulkAction && (isSuperAdmin || !isPrivilegedProfile({ roles: row.profile.roles }))

  const filteredSorted = useMemo(() => {
    let r = rows
    if (roleFilter) r = r.filter((row) => row.profile.roles.includes(roleFilter))
    const q = nameQuery.trim().toLowerCase()
    if (q) {
      r = r.filter((row) => {
        const last = row.displayLast.toLowerCase()
        const first = row.displayFirst.toLowerCase()
        return (
          last.includes(q) ||
          first.includes(q) ||
          `${last}, ${first}`.includes(q) ||
          `${first} ${last}`.includes(q) ||
          (googleNameOf(row) ?? '').toLowerCase().includes(q) ||
          (row.displayGuardCode ?? '').toLowerCase().includes(q) ||
          (row.profile.email ?? '').toLowerCase().includes(q)
        )
      })
    }
    if (sortKey === 'attention') {
      // Initial Unlinked ordering: rows that HAVE a suggested guard-code match
      // first, then by guard_name asc. Handled here (not sortRows) because
      // matchByGuardCode is only in scope at the component level.
      const hasMatch = (row: Row) => {
        if (!claimedGroup) return false
        return !!lookupMatch(matchByGuardCode, row.displayGuardCode)
      }
      return [...r].sort((a, b) => {
        const am = hasMatch(a) ? 1 : 0
        const bm = hasMatch(b) ? 1 : 0
        if (am !== bm) return bm - am // hasMatch desc
        let cmp = compareStrs(a.displayLast, b.displayLast)
        if (cmp === 0) cmp = compareStrs(a.displayFirst, b.displayFirst)
        return cmp
      })
    }
    return sortRows(r, sortKey, sortDir)
  }, [rows, sortKey, sortDir, roleFilter, nameQuery, claimedGroup, matchByGuardCode])

  // The possible match for an unlinked row (claimedGroup only), looked up by the guard code the person typed.
  const nameMatchFor = (r: Row): LinkMatch | undefined =>
    matchByName && Object.hasOwn(matchByName, r.profile.id) ? matchByName[r.profile.id] : undefined
  const matchFor = (r: Row): LinkMatch | undefined =>
    claimedGroup ? lookupMatch(matchByGuardCode, r.displayGuardCode) : nameMatchFor(r)
  // The Pending table gets a Possible match column only when the page looked names up.
  const showNameMatchCol = !claimedGroup && !!matchByName

  // "Link one by one": the plain cases among the sign-ups as filtered and sorted here, all pages. A name-only match, office staff, a code
  // several employees share or an employee who has left needs an individual look. The server refuses the same again.
  const queueItems: QueueItem[] = claimedGroup ? filteredSorted.flatMap((r) => {
    const p = r.profile
    const m = lookupMatch(matchByGuardCode, r.displayGuardCode)
    if (!m || m.code_shared || isPermanentOutStatus(m.status) || r.linked || p.status !== 'pending' || !p.profile_form_submitted_at || p.office_staff_claim) return []
    return [{ userId: p.id, email: p.email, code: (r.displayGuardCode ?? '').trim(), employeeId: m.id, submittedAt: p.profile_form_submitted_at }]
  }) : []

  // Employee status + Detachment columns show the linked employee's values. Unlinked (claimedGroup) never has
  // them: the suggested employee's status/detachment sit under the Possible match cell instead. A section with
  // no linked row would show "—" on every row: hide them.
  const showEmployeeCols = !claimedGroup && rows.some((r) => r.linked)

  const total = filteredSorted.length
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  const safePage = Math.min(page, pageCount)
  const start = (safePage - 1) * pageSize
  const pageRows = filteredSorted.slice(start, start + pageSize)

  // Reset to page 1 when filter / sort / size shrinks total below current page.
  if (page !== safePage) setPage(safePage)

  useEffect(() => {
    const wanted = jumpPending.current
    if (!wanted) return
    // The page is read from the unfiltered list: wait until the resets queued with the jump have rendered.
    if (roleFilter || nameQuery) return
    const target = pageOfRow(filteredSorted.map((r) => r.profile.id), wanted, pageSize)
    if (target === null) return
    jumpPending.current = null
    // UsersTabs scrolls to the row in the commit that switches the tab, before this page change has rendered the row, so for a row
    // beyond the current page this section scrolls to it itself once it is on screen.
    if (target !== page) scrollAfterJump.current = wanted
    setPage(target)
  }, [jumpCount, focusedId, filteredSorted, pageSize, page, roleFilter, nameQuery])

  useEffect(() => {
    const wanted = scrollAfterJump.current
    if (!wanted) return
    const rowEl = Array.from(document.querySelectorAll<HTMLElement>(`[data-account-row="${CSS.escape(wanted)}"]`)).find((n) => n.offsetParent !== null)
    if (!rowEl) return
    scrollAfterJump.current = null
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    // 'center', not 'start': a row has no scroll margin, so at the top it would sit behind the sticky toolbar.
    rowEl.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' })
  }, [safePage, focusedId, pageRows])

  // Selection helpers (scoped to the current page for the select-all toggle;
  // the selection Set itself persists across pages within the same filter).
  const selectablePageRows = bulkAction ? pageRows.filter(canSelectRow) : []
  const allPageSelected =
    selectablePageRows.length > 0 && selectablePageRows.every((r) => selected.has(r.profile.id))
  const somePageSelected = selectablePageRows.some((r) => selected.has(r.profile.id))
  const stampOf = (row: Row) => row.profile.profile_form_submitted_at ?? null
  function toggleRow(row: Row) {
    const id = row.profile.id
    setSelected((prev) => {
      const next = new Map(prev)
      if (next.has(id)) next.delete(id)
      else next.set(id, stampOf(row))
      return next
    })
  }
  function toggleAllOnPage() {
    setSelected((prev) => {
      const next = new Map(prev)
      if (allPageSelected) selectablePageRows.forEach((r) => next.delete(r.profile.id))
      else selectablePageRows.forEach((r) => { if (!next.has(r.profile.id)) next.set(r.profile.id, stampOf(r)) })
      return next
    })
  }

  function handleExportCsv() {
    const csv = toCsv<Row>(
      [
        { header: '#', accessor: (_r) => filteredSorted.indexOf(_r) + 1 },
        { header: 'Email', accessor: (r) => r.profile.email ?? '' },
        { header: 'Guard code', accessor: (r) => r.displayGuardCode ?? (r.profile.office_staff_claim ? 'Office staff (no guard code)' : '') },
        { header: 'Guard name', accessor: (r) => { const g = googleNameOf(r); return g ? `${g} (name on the account)` : nameCell(r.displayLast, r.displayFirst) } },
        { header: 'Contact number', accessor: (r) => r.displayContact ?? '' },
        // The export always has both employee columns (blank when unlinked and unmatched; a possible match's value is suffixed); showEmployeeCols only shapes the on-screen table, and Unlinked hides both there.
        { header: 'Employee status', accessor: (r) => {
          if (r.linked?.status) return employeeStatusLabel(r.linked.status)
          const m = r.linked ? undefined : matchFor(r)
          return m?.status ? `${employeeStatusLabel(m.status)} (possible match)` : ''
        } },
        { header: 'Account status', accessor: (r) => accountStatusLabel(r.profile.status) },
        { header: 'Detachment', accessor: (r) => {
          if (r.linked) return r.linked.detachment_name ?? ''
          const name = matchFor(r)?.detachment_name
          return name ? `${name} (possible match)` : ''
        } },
        // The Unlinked office-staff hint (name match only, never a link) rides in its own column: Unlinked has no by-name column on screen.
        ...(claimedGroup ? [{ header: 'Office staff name match', accessor: (r: Row) => {
          const m = !r.linked && r.profile.office_staff_claim && !r.displayGuardCode ? nameMatchFor(r) : undefined
          return m ? `Office staff? Name matches ${m.guard_code ? `guard ${m.guard_code}` : 'an employee'}${officeHintReason(m)}: ${m.full_name}` : ''
        } }] : []),
        ...(showNameMatchCol ? [{ header: 'Possible match (by name)', accessor: (r: Row) => nameMatchFor(r)?.full_name ?? '' }] : []),
        { header: 'Roles', accessor: (r) => (r.profile.roles ?? []).map(getRoleLabel).join('; ') },
        { header: 'Last active', accessor: (r) => (r.lastActivity ? formatJoined(r.lastActivity) : 'Never') },
        { header: 'Last seen', accessor: (r) => (r.lastSeen ? formatJoined(r.lastSeen) : '—') },
        { header: 'Date joined', accessor: (r) => formatJoined(r.profile.created_at) },
      ],
      filteredSorted,
    )
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    download(blob, `users-${title.toLowerCase().replace(/\s+/g, '-')}.csv`)
  }

  return (
    // UsersTabs sets the scroll margin that keeps this section's title clear of its sticky toolbar.
    <section id={anchorId} className="flex flex-col">
      {notice && (
        <div role="status" className="bg-blue-50 border border-blue-200 rounded-lg px-3 py-2 text-xs text-blue-800 mb-3">
          {notice}
        </div>
      )}
      <TableToolbar
        title={title}
        moreActive={!!roleFilter}
        shown={filteredSorted.length}
        total={rows.length}
        query={nameQuery}
        onQuery={(q) => { setNameQuery(q); setPage(1); clearSelection() }}
        more={<>
        <label className="text-xs text-gray-500">Filter by role</label>
        <select
          value={roleFilter}
          onChange={(e) => { setRoleFilter(e.target.value as UserRole | ''); clearSelection() }}
          className={cn(TAP_SELECT_MD, 'text-base md:text-xs border border-gray-300 rounded-md px-2 py-1 focus:outline-none focus:ring-2 focus:ring-blue-500')}
        >
          <option value="">All</option>
          {ROLES.map((r) => (
            <option key={r} value={r}>{getRoleLabel(r)}</option>
          ))}
        </select>
        <button
          type="button"
          onClick={handleExportCsv}
          disabled={filteredSorted.length === 0}
          className={cn(TAP_MD, 'text-xs border border-gray-300 rounded-md px-2 py-1 bg-white text-gray-700 hover:bg-gray-50 disabled:opacity-40')}
          title="Download the currently filtered + sorted rows as CSV"
        >
          Export CSV
        </button>
        </>}
      />

      {claimedGroup && <LinkQueue items={queueItems} />}

      {nextStep && <p className="order-last mt-2 text-xs text-gray-500 md:order-none md:mt-0 md:mb-2">{nextStep}</p>}

      {claimedGroup && (
        <p className="mb-2 hidden items-start gap-1.5 self-start rounded-md border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-800 md:inline-flex">
          <span aria-hidden className="mt-px font-bold">!</span>
          <span>
            The <span className="font-semibold">email, guard code, name &amp; contact</span> below are
            self-reported on the sign-up form — verify before linking.
          </span>
        </p>
      )}

      {filteredSorted.length === 0 ? (
        <div className="bg-white rounded-xl border border-gray-200 p-6 text-center text-sm text-gray-400">
          {rows.length === 0 ? empty : 'No accounts match this filter.'}
        </div>
      ) : (
        <>
          {/* Mobile: stacked cards */}
          <div className="space-y-3 md:hidden">
            {pageRows.map((r, i) => {
              const match = claimedGroup ? lookupMatch(matchByGuardCode, r.displayGuardCode) : undefined
              return (
                <div key={r.profile.id} data-account-row={r.profile.id} className={focusedId === r.profile.id ? 'rounded-lg ring-2 ring-blue-500' : undefined}>
                <UserCard
                  row={r}
                  index={start + i + 1}
                  isSuperAdmin={isSuperAdmin}
                  canOpenEmployees={canOpenEmployees}
                  claimedGroup={claimedGroup}
                  match={match}
                  nameMatch={nameMatchFor(r)}
                  showNameMatch={showNameMatchCol}
                  nameMatchesUnavailable={nameMatchesUnavailable}
                  matchesUnavailable={matchesUnavailable && !!r.displayGuardCode?.trim()}
                  stalePendingAfterDays={stalePendingAfterDays}
                  now={now}
                  showEmployeeCols={showEmployeeCols}
                  selectable={canSelectRow(r)}
                  selected={selected.has(r.profile.id)}
                  onToggleSelect={() => toggleRow(r)}
                />
                </div>
              )
            })}
          </div>

          {/* Desktop: table. TableShell has no fixed-height inner scroller (the page grows
              with Rows per page) and scrolls sideways on narrow viewports; the min-width
              keeps every column readable. */}
          <TableShell
            minWidth={claimedGroup ? 1280 : 1120 + (showEmployeeCols ? 240 : 0) + (showNameMatchCol ? 300 : 0)}
            head={
              <>
                  {bulkAction && (
                    <th className="px-3 py-2 w-8">
                      {/* This is why the select-all keeps a marker where the <th>'s
                          SortHeader button above took the constant: `min-height` applies
                          to a replaced element, so a TAP_* family would size the 16px
                          GLYPH rather than a hit area (#1035), and a replaced element
                          paints no `::before` for a slop. The correct shape is a wrapping
                          <label>, and there is nothing to gain by adding one here.
                          tap-ok: a bare native checkbox, in a <table> that only ever
                          renders inside a static `hidden md:block` — the phone gets the
                          stacked UserCard list, which carries its own checkbox. */}
                      <input
                        type="checkbox"
                        aria-label="Select all on this page"
                        checked={allPageSelected}
                        ref={(el) => { if (el) el.indeterminate = !allPageSelected && somePageSelected }}
                        onChange={toggleAllOnPage}
                        disabled={selectablePageRows.length === 0}
                        className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 align-middle"
                      />
                    </th>
                  )}
                  <th className={`${TH} w-10`}>#</th>
                  <SortHeader label="Email"          active={sortKey==='email'}       dir={sortDir} onClick={() => toggleSort('email')}       className={claimedGroup ? 'bg-amber-50 text-amber-700' : ''} />
                  {claimedGroup ? (
                    // One column for what the sign-up typed (name, then code · number): the Possible match cell
                    // repeats the employee's own code and number with a ✓ / ≠ against these.
                    <SortHeader label="Typed at sign-up" active={sortKey==='guard_name'} dir={sortDir} onClick={() => toggleSort('guard_name')} className="bg-amber-50 text-amber-700"
                      extra={[
                        { label: 'Code', ariaLabel: 'Sort by typed guard code', active: sortKey === 'guard_code', onClick: () => toggleSort('guard_code') },
                        { label: 'Number', ariaLabel: 'Sort by typed contact number', active: sortKey === 'contact', onClick: () => toggleSort('contact') },
                      ]} />
                  ) : (
                    <>
                      <SortHeader label="Guard code"     active={sortKey==='guard_code'}  dir={sortDir} onClick={() => toggleSort('guard_code')}  className={claimedGroup ? 'bg-amber-50 text-amber-700' : ''} />
                      <SortHeader label="Guard name"     active={sortKey==='guard_name'}  dir={sortDir} onClick={() => toggleSort('guard_name')}  className={claimedGroup ? 'bg-amber-50 text-amber-700' : ''} />
                      <SortHeader label="Contact number" active={sortKey==='contact'}     dir={sortDir} onClick={() => toggleSort('contact')}     className={claimedGroup ? 'bg-amber-50 text-amber-700' : ''} />
                    </>
                  )}
                  {showEmployeeCols && <th className={TH}>Employee status</th>}
                  <th className={TH}>Account status</th>
                  {showEmployeeCols && <th className={TH}>Detachment</th>}
                  <SortHeader label="Date joined"    active={sortKey==='date_joined'} dir={sortDir} onClick={() => toggleSort('date_joined')} />
                  <SortHeader label="Last active"    active={sortKey==='last_activity'} dir={sortDir} onClick={() => toggleSort('last_activity')} />
                  {claimedGroup && (
                    <th
                      className={TH}
                      title="Possible match by guard code — the profile self-reported this guard code at sign-up. NOT an established link yet; admin must explicitly link."
                    >
                      Possible match
                    </th>
                  )}
                  {showNameMatchCol && (
                    <th
                      className={TH}
                      title="Possible match by NAME, not by guard code: the account's name fits exactly one employee with no login. NOT an established link; an admin must compare and link."
                    >
                      Possible match (by name)
                    </th>
                  )}
                  <th className={TH}>Roles</th>
                  <th className={`${TH} ${PIN_HEAD}`}>Action</th>
              </>
            }
          >
                {pageRows.map((r, i) => {
                  const match = claimedGroup ? lookupMatch(matchByGuardCode, r.displayGuardCode) : undefined
                  // Tint the self-reported columns amber so the "claimed, not
                  // verified" signal reads at the cell level too, not just the header.
                  const claim = claimedGroup ? 'bg-amber-50/50' : ''
                  // The name exactly as the Guard name column shows it; the claimed table's "Typed at sign-up" cell reuses it.
                  const nameNode = (
                    r.linked ? (
                      // `TAP_MD` is INERT here, exactly as on `SortHeader`'s button
                      // above: this <table> is only ever rendered inside a static
                      // `hidden md:block` and the phone gets the stacked UserCard list
                      // instead, so there is no box to size below `md` and from `md` up
                      // the constant reverts. Constant rather than a desktop-only
                      // opt-out marker — that claim has shipped FALSE twice (#1004,
                      // #1009). The anchor sits in flow content inside its `<td>`, so
                      // it needs `inline-flex items-center` for the min-height to bind
                      // at all; `md:inline` keeps the desktop cell byte-identical.
                      <Link
                        href={`/dashboard/admin/human-resources/employees/${r.linked.id}`}
                        className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-700 hover:text-blue-900 hover:underline')}
                      >
                        {nameCell(r.displayLast, r.displayFirst)}
                      </Link>
                    ) : googleNameOf(r) ? (
                      <GoogleName name={googleNameOf(r) as string} />
                    ) : (
                      nameCell(r.displayLast, r.displayFirst)
                    )
                  )
                  return (
                  <tr key={r.profile.id} data-account-row={r.profile.id} className={`group/row align-top transition-colors hover:bg-gray-50/70 ${selected.has(r.profile.id) ? 'bg-blue-50/60' : ''} ${focusedId === r.profile.id ? 'bg-blue-50 outline outline-2 -outline-offset-2 outline-blue-500' : ''}`}>
                    {bulkAction && (
                      <td className={`${TD} align-middle`}>
                        {canSelectRow(r) && (
                          // Same structural reason as the select-all in the header above: a
                          // replaced element takes the min-height on its glyph and paints no
                          // `::before` for a slop.
                          // tap-ok: a bare native checkbox, in a <table> that only ever renders
                          // inside a static `hidden md:block` — the phone gets the stacked
                          // UserCard list with its own checkbox.
                          <input
                            type="checkbox"
                            aria-label={`Select ${r.profile.email ?? r.profile.full_name ?? r.profile.id}`}
                            checked={selected.has(r.profile.id)}
                            onChange={() => toggleRow(r)}
                            className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                          />
                        )}
                      </td>
                    )}
                    <td className={`${TD} text-gray-400 text-xs tabular-nums`}>{start + i + 1}</td>
                    <td className={`${TD} text-gray-600 ${claim}`}>
                      <span className="inline-flex items-center gap-1 group">
                        <span className="truncate">{r.profile.email}</span>
                        <CopyButton value={r.profile.email} label="Email" className="opacity-0 group-hover:opacity-100 focus:opacity-100" />
                      </span>
                    </td>
                    {claimedGroup ? (
                      <td className={`${TD} ${claim}`}>
                        <div className="font-medium text-foreground">{nameNode}</div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
                          {r.displayGuardCode ? (
                            <span className="inline-flex items-center gap-1 group font-mono">
                              <span>{r.displayGuardCode}</span>
                              <CopyButton value={r.displayGuardCode} label="Guard code" className="opacity-0 group-hover:opacity-100 focus:opacity-100" />
                            </span>
                          ) : r.profile.office_staff_claim ? <OfficeStaffBadge /> : null}
                          {(r.displayGuardCode || r.profile.office_staff_claim) && r.displayContact && <span aria-hidden>·</span>}
                          {r.displayContact ? (
                            <span className="inline-flex items-center gap-1 group">
                              <span>{r.displayContact}</span>
                              <CopyButton value={r.displayContact} label="Contact number" className="opacity-0 group-hover:opacity-100 focus:opacity-100" />
                            </span>
                          ) : <span>—</span>}
                        </div>
                      </td>
                    ) : (
                      <>
                        <td className={`${TD} text-gray-600 font-mono text-xs ${claim}`}>
                          {r.displayGuardCode ? (
                            <span className="inline-flex items-center gap-1 group">
                              <span>{r.displayGuardCode}</span>
                              <CopyButton value={r.displayGuardCode} label="Guard code" className="opacity-0 group-hover:opacity-100 focus:opacity-100" />
                            </span>
                          ) : r.profile.office_staff_claim ? <OfficeStaffBadge /> : '—'}
                        </td>
                        <td className={`${TD} font-medium text-gray-900 ${claim}`}>
                          {nameNode}
                        </td>
                        <td className={`${TD} text-gray-600 ${claim}`}>{r.displayContact ?? '—'}</td>
                      </>
                    )}
                    {showEmployeeCols && <td className={`${TD} text-gray-600 text-xs`}>{employeeStatusLabel(r.linked?.status)}</td>}
                    <td className={TD}><AccountStatusChip status={r.profile.status} /></td>
                    {showEmployeeCols && <td className={`${TD} text-gray-600 text-xs`}>{r.linked?.detachment_name ?? '—'}</td>}
                    <td className={`${TD} text-gray-500 whitespace-nowrap`}>
                      {formatJoined(r.profile.created_at)}
                      {stalePendingAfterDays != null && daysSince(r.profile.created_at, now) > stalePendingAfterDays && (
                        <span className="ml-1.5 inline-flex items-center rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 border border-amber-200">
                          ⚠ {daysSince(r.profile.created_at, now)}d
                        </span>
                      )}
                      {claimedGroup && r.profile.profile_form_submitted_at && (
                        <div className="text-gray-400 text-[10px]">Details sent {relTime(r.profile.profile_form_submitted_at, now)}</div>
                      )}
                    </td>
                    <td className={`${TD} whitespace-nowrap`} title={r.lastActivity ? formatJoined(r.lastActivity) : 'No recorded action'}>
                      {r.lastActivity == null ? (
                        <span className="text-gray-400">Never</span>
                      ) : daysSince(r.lastActivity, now) > 30 ? (
                        <span className="inline-flex items-center rounded-full bg-amber-50 px-1.5 py-0.5 text-xs text-amber-700 border border-amber-200">
                          {relTime(r.lastActivity, now)}
                        </span>
                      ) : (
                        <span className="text-gray-600 text-xs">{relTime(r.lastActivity, now)}</span>
                      )}
                      {r.lastSeen && (
                        <div className="text-gray-400 text-[10px]">seen {relTime(r.lastSeen, now)}</div>
                      )}
                    </td>
                    {claimedGroup && (
                      // min width: the name, "(suggested)" and Link stay on one line, with the status · detachment line under them
                      <td className={`${TD} text-xs min-w-[18rem]`}>
                        <div className="flex flex-col gap-1">
                        {matchesUnavailable && !match ? null : <ReasonChip reason={linkReason(match, typedPartsOf(r), !!r.displayGuardCode?.trim())} />}
                        {match ? (
                          <InlineLinkMatch
                            typedNameParts={typedPartsOf(r)}
                            userId={r.profile.id}
                            email={r.profile.email}
                            guardCode={r.displayGuardCode}
                            typedName={typedNameOf(r)}
                            typedContact={r.displayContact}
                            submittedAt={r.profile.profile_form_submitted_at ?? null}
                            match={match}
                            isSuperAdmin={isSuperAdmin}
                            canOpenEmployees={canOpenEmployees}
                          />
                        ) : matchesUnavailable && r.displayGuardCode?.trim() ? (
                          <MatchesUnavailable />
                        ) : r.profile.office_staff_claim ? (
                          <OfficeStaffCell row={r} nameMatch={nameMatchFor(r)} nameMatchesUnavailable={nameMatchesUnavailable} canOpenEmployees={canOpenEmployees} />
                        ) : (
                          <span className="text-gray-400">No employee with this code</span>
                        )}
                        </div>
                      </td>
                    )}
                    {showNameMatchCol && (
                      <td className={`${TD} text-xs min-w-[18rem]`}>
                        <div className="flex flex-col gap-1">
                        <ReasonChip reason={nameMatchFor(r) ? linkReason(nameMatchFor(r), googleNameOf(r) ?? '', false) : null} />
                        {nameMatchFor(r) ? (
                          <InlineLinkMatch
                            userId={r.profile.id}
                            email={r.profile.email}
                            guardCode={null}
                            matchedBy="name"
                            typedName={googleNameOf(r) ?? ''}
                            typedContact={null}
                            submittedAt={r.profile.profile_form_submitted_at ?? null}
                            match={nameMatchFor(r) as LinkMatch}
                            isSuperAdmin={isSuperAdmin}
                            canOpenEmployees={canOpenEmployees}
                          />
                        ) : nameMatchesUnavailable && googleNameOf(r) ? (
                          <MatchesUnavailable />
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                        </div>
                      </td>
                    )}
                    <td className={TD}>
                      <RoleChips roles={r.profile.roles} />
                      <ClassificationChips roles={r.profile.roles} classifications={r.profile.admin_classifications} />
                    </td>
                    <td className={`${TD} ${PIN_CELL} ${selected.has(r.profile.id) || focusedId === r.profile.id ? 'bg-blue-50' : PIN_BG}`}>
                      <UserActions
                        profile={r.profile}
                        linkedEmployee={
                          r.linked
                            ? {
                                id: r.linked.id,
                                guard_code: r.linked.guard_code,
                                full_name: r.linked.full_name,
                                employee_type: r.linked.employee_type,
                              }
                            : null
                        }
                        isSuperAdmin={isSuperAdmin}
                        canOpenEmployees={canOpenEmployees}
                        linkedEmployees={r.linkedEmployees}
                      />
                    </td>
                  </tr>
                  )
                })}
          </TableShell>

          <TablePager total={total} page={safePage} pageSize={pageSize} onPageSize={(n) => { setPageSize(n); setPage(1) }} onPage={setPage} />

          {bulkAction && selected.size > 0 && (
            <BulkActionBar
              action={bulkAction}
              selectedIds={[...selected.keys()]}
              formSubmittedAtById={Object.fromEntries(selected)}
              onClear={clearSelection}
              onClearIds={(ids) => setSelected((prev) => { const next = new Map(prev); for (const id of ids) next.delete(id); return next })}
              canPromote={canPromote && isSuperAdmin}
            />
          )}
        </>
      )}
    </section>
  )
}

function UserCard({
  row,
  index,
  isSuperAdmin,
  canOpenEmployees = false,
  claimedGroup = false,
  match,
  nameMatch,
  showNameMatch = false,
  nameMatchesUnavailable = false,
  matchesUnavailable = false,
  stalePendingAfterDays,
  now,
  showEmployeeCols = true,
  selectable = false,
  selected = false,
  onToggleSelect,
}: {
  row: Row
  index: number
  isSuperAdmin: boolean
  canOpenEmployees?: boolean
  claimedGroup?: boolean
  match?: LinkMatch
  nameMatch?: LinkMatch
  showNameMatch?: boolean
  nameMatchesUnavailable?: boolean
  matchesUnavailable?: boolean
  stalePendingAfterDays?: number
  now: number
  showEmployeeCols?: boolean
  selectable?: boolean
  selected?: boolean
  onToggleSelect?: () => void
}) {
  const stale = stalePendingAfterDays != null && daysSince(row.profile.created_at, now) > stalePendingAfterDays
  const stalePill = stale ? (
    <span className="ml-1.5 inline-flex items-center rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 border border-amber-200">
      ⚠ {daysSince(row.profile.created_at, now)}d
    </span>
  ) : null
  return (
    <div className={cn(MOBILE_CARD, selected && 'border-blue-300 ring-1 ring-blue-200')}>
      <div className="flex items-start justify-between gap-3">
        {selectable && (
          <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center shrink-0')}>
            {/* tap-ok: wrapping <label> above carries TAP_ICON_MD — a native checkbox is a replaced element and generates no ::before for a slop; the row is items-start so a real fixed box (not a slop) is used instead */}
            <input
              type="checkbox"
              aria-label={`Select ${row.profile.email ?? row.profile.full_name ?? row.profile.id}`}
              checked={selected}
              onChange={onToggleSelect}
              className="h-4 w-4 shrink-0 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
          </label>
        )}
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-gray-900 truncate">
            <span className="text-gray-400 mr-2">{index}.</span>
            {row.linked ? (
              <Link
                href={`/dashboard/admin/human-resources/employees/${row.linked.id}`}
                className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-700 hover:text-blue-900 hover:underline')}
              >
                {nameCell(row.displayLast, row.displayFirst)}
              </Link>
            ) : googleNameOf(row) ? (
              <GoogleName name={googleNameOf(row) as string} />
            ) : (
              nameCell(row.displayLast, row.displayFirst)
            )}
          </p>
          {!claimedGroup ? (
            <p className="text-sm text-gray-500 flex items-center gap-1">
              <span className="truncate">{row.profile.email}</span>
              <CopyButton value={row.profile.email} label="Email" />
            </p>
          ) : (
            // Claimed cards keep email in the amber box below, so the name's
            // subline would be empty and the date would float far to the
            // right. Put the joined date here instead, snug under the name.
            <p className="text-xs text-gray-400">Joined {formatJoined(row.profile.created_at)}{stalePill}</p>
          )}
        </div>
        {!claimedGroup && (
          <p className="text-xs text-gray-400 whitespace-nowrap">
            {formatJoined(row.profile.created_at)}{stalePill}
          </p>
        )}
      </div>
      {claimedGroup && (
        <div className="flex flex-col gap-1 text-xs">
          {matchesUnavailable && !match ? null : <ReasonChip reason={linkReason(match, typedPartsOf(row), !!row.displayGuardCode?.trim())} />}
          {match ? (
            <InlineLinkMatch
              typedNameParts={typedPartsOf(row)}
              userId={row.profile.id}
              email={row.profile.email}
              guardCode={row.displayGuardCode}
              typedName={typedNameOf(row)}
              typedContact={row.displayContact}
              submittedAt={row.profile.profile_form_submitted_at ?? null}
              match={match}
              isSuperAdmin={isSuperAdmin}
              canOpenEmployees={canOpenEmployees}
            />
          ) : matchesUnavailable && row.displayGuardCode?.trim() ? (
            <MatchesUnavailable />
          ) : row.profile.office_staff_claim ? (
            <OfficeStaffCell row={row} nameMatch={nameMatch} nameMatchesUnavailable={nameMatchesUnavailable} canOpenEmployees={canOpenEmployees} />
          ) : (
            <span className="text-gray-400">No employee with this code</span>
          )}
        </div>
      )}
      {showNameMatch && (nameMatch || (nameMatchesUnavailable && googleNameOf(row))) && (
        <div className="flex flex-col gap-1 text-xs">
          {nameMatch ? <ReasonChip reason={linkReason(nameMatch, googleNameOf(row) ?? '', false)} /> : null}
          {nameMatch ? (
            <InlineLinkMatch
              userId={row.profile.id}
              email={row.profile.email}
              guardCode={null}
              matchedBy="name"
              typedName={googleNameOf(row) ?? ''}
              typedContact={null}
              submittedAt={row.profile.profile_form_submitted_at ?? null}
              match={nameMatch}
              isSuperAdmin={isSuperAdmin}
              canOpenEmployees={canOpenEmployees}
            />
          ) : (
            <MatchesUnavailable />
          )}
        </div>
      )}
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500">
        {showEmployeeCols && <span>Employee: <span className="text-gray-700">{employeeStatusLabel(row.linked?.status)}</span></span>}
        <span className="inline-flex items-center gap-1">Account: <AccountStatusChip status={row.profile.status} /></span>
        {showEmployeeCols && <span>Detachment: <span className="text-gray-700">{row.linked?.detachment_name ?? '—'}</span></span>}
      </p>
      {claimedGroup && row.profile.profile_form_submitted_at && (
        <p className="text-[11px] text-gray-400">Details sent {relTime(row.profile.profile_form_submitted_at, now)}</p>
      )}
      <p className="text-[11px] text-gray-500">
        Active {relTime(row.lastActivity, now)}
        {row.lastSeen && <span className="text-gray-400"> · seen {relTime(row.lastSeen, now)}</span>}
      </p>
      {claimedGroup ? (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 space-y-1">
          <p className="text-[10px] font-bold uppercase tracking-wide text-amber-700">Claimed — verify before linking</p>
          <div className="text-xs text-gray-700 flex items-center gap-1">
            <span className="truncate">Email: <span className="text-gray-900">{row.profile.email}</span></span>
            <CopyButton value={row.profile.email} label="Email" />
          </div>
          {/* Typed at sign-up: the name is the card's heading; the code and number sit on one line, as in the table's "Typed at sign-up" cell. */}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-gray-700">
            <span className="inline-flex items-center gap-1">
              Guard code:{' '}
              {row.displayGuardCode == null && row.profile.office_staff_claim ? <OfficeStaffBadge /> : <span className="font-mono">{row.displayGuardCode ?? '—'}</span>}
              <CopyButton value={row.displayGuardCode} label="Guard code" />
            </span>
            <span aria-hidden>·</span>
            <span className="inline-flex items-center gap-1">
              Contact: {row.displayContact ?? '—'}
              <CopyButton value={row.displayContact} label="Contact number" />
            </span>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500">
          <span>Contact: <span className="text-gray-700">{row.displayContact ?? '—'}</span></span>
          <span className="inline-flex items-center gap-1">
            Guard code:{' '}
            {row.displayGuardCode == null && row.profile.office_staff_claim ? <OfficeStaffBadge /> : <span className="text-gray-700 font-mono">{row.displayGuardCode ?? '—'}</span>}
            <CopyButton value={row.displayGuardCode} label="Guard code" />
          </span>
        </div>
      )}
      <RoleChips roles={row.profile.roles} />
      <ClassificationChips roles={row.profile.roles} classifications={row.profile.admin_classifications} />
      <UserActions
        profile={row.profile}
        linkedEmployee={
          row.linked
            ? {
                id: row.linked.id,
                guard_code: row.linked.guard_code,
                full_name: row.linked.full_name,
                employee_type: row.linked.employee_type,
              }
            : null
        }
        isSuperAdmin={isSuperAdmin}
        canOpenEmployees={canOpenEmployees}
        linkedEmployees={row.linkedEmployees}
      />
    </div>
  )
}
