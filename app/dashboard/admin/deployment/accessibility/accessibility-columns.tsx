// Column definitions for the Overdue (By guard) and Submissions lists, as ResponsiveTable columns: the table shows every column, the phone card takes
// name / code / chips / fact / main action / menu from the tagged ones and puts the rest in Details. Imported only by client components.
import Link from 'next/link'
import { AlertTriangle } from 'lucide-react'
import type { RTColumn } from '@/components/cards/responsive-table'
import type { MobileSortOption } from '@/components/tables/MobileSortSelect'
import { SortButton } from '@/components/tables/SortableTh'
import { Button } from '@/components/ui/button'
import { StatusChip } from '@/components/ui/status-chip'
import type { OverdueRow, SubmissionRow } from '@/lib/accessibility/loader'
import { noAccountReasonText } from '@/lib/accessibility/chase'
import { neverSubmittedHint } from '@/lib/accessibility/overdue'
import { formatTimestampDatePHT } from '@/lib/datetime/pht'
import type { SortState } from '@/lib/queue-page/sort'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtTime } from '@/components/datetime/PhtTime'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import { RowTick } from '@/components/admin/list/bulk'

function humanField(k: string): string {
  return k.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

/** What the guard-name cells need from the page: a link only when the viewer may open the HR profile (a deployment-only viewer would just bounce). */
export type NameLinkOpts = { canViewEmployees: boolean }
/** The active sort and the header click; without `onSort` the headers are plain labels. */
export type SortOpts = { sort?: SortState; onSort?: (key: string) => void }

export const profileHref = (employeeId: string) => `/dashboard/admin/human-resources/employees/${employeeId}`

/** The guard's name, linked to their HR profile when the viewer can see it and the row knows the employee (a no-account row has an employee but no login). */
export function GuardName({ name, employeeId, canView, className, stopClick }: {
  name: string; employeeId: string | null; canView: boolean; className?: string
  /** Inside a clickable table row: the link opens the profile, not the row. */
  stopClick?: boolean
}) {
  if (!canView || !employeeId) return <span className={className}>{name}</span>
  return (
    <Link
      href={profileHref(employeeId)}
      onClick={stopClick ? (e) => e.stopPropagation() : undefined}
      className={cn(TAP_MD, 'inline-flex items-center md:inline text-link hover:underline', className)}
    >
      {name}
    </Link>
  )
}

/** A sortable header: the shared sort button, the column's `aria-sort`, and the plain label for the phone card's Details. */
export function sortHead(label: string, key: string, o: SortOpts): Pick<RTColumn<never>, 'label' | 'thAriaSort' | 'cardLabel'> {
  if (!o.onSort) return { label, cardLabel: label }
  const active = o.sort?.key === key
  return {
    label: <SortButton label={label} active={active} dir={active ? o.sort!.dir : null} onSort={() => o.onSort!(key)} />,
    thAriaSort: active ? (o.sort!.dir === 'asc' ? 'ascending' : 'descending') : 'none',
    cardLabel: label,
  }
}

export const muted = 'text-xs text-muted-foreground'
/** Tighter cell padding on the Overdue table: with the pinned Actions column it must fit a 1366 screen's panel without a sideways scroll. */
const TIGHT = { thClassName: 'px-1.5', tdClassName: 'px-1.5' }
/** A long email wraps inside its cell instead of widening the column. */
const wrapText = '[overflow-wrap:anywhere]'

/** The phone's Sort list: the same columns the table headers sort (the cards have no headers). Keys are the `?sort=` keys the headers write. */
export const OVERDUE_SORT_OPTIONS: MobileSortOption[] = [
  { key: 'guardName', label: 'Guard', kind: 'text' }, { key: 'guardCode', label: 'Guard code', kind: 'text' },
  { key: 'detachmentName', label: 'Detachment', kind: 'text' }, { key: 'lastSubmittedAt', label: 'Last filed', kind: 'date' },
  { key: 'daysOverdue', label: 'Days overdue', kind: 'number' }, { key: 'lastNudgedAt', label: 'Last reminded', kind: 'date' },
]
export const SUBMISSION_SORT_OPTIONS: MobileSortOption[] = [{ key: 'submittedAt', label: 'Submitted', kind: 'date' }]

// ---------------------------------------------------------------- overdue list

export type OverdueColumnOpts = NameLinkOpts & SortOpts & {
  canEdit?: boolean
  /** Select mode: a tick column on the table, a tick in front of the name on the phone. */
  bulk?: boolean
  busy?: boolean
  onRemind?: (r: OverdueRow) => void
}

/** A no-account guard has no login to remind: they are chased in person (the By detachment pack). */
const canRemind = (r: OverdueRow) => r.status !== 'no_account'
const ticksFor = (r: OverdueRow) => r.status !== 'no_account'

function overdueMenu(r: OverdueRow, o: OverdueColumnOpts) {
  const items: RowMenuItem[] = []
  if (o.canViewEmployees && r.employeeId) {
    items.push({ key: 'profile', label: 'Open profile', href: profileHref(r.employeeId) })
    items.push({
      key: 'copy', label: 'Copy link',
      onSelect: () => { void import('@/components/CopyLinkButton').then((m) => m.copyAppLink(profileHref(r.employeeId!), 'Profile link')) },
    })
  }
  return <RowMenu who={r.guardName ?? r.email} items={items} />
}

function remindButton(r: OverdueRow, o: OverdueColumnOpts) {
  if (!o.canEdit || !canRemind(r)) return null
  return (
    <Button type="button" aria-label={`Send reminder to ${r.guardName ?? r.email}`} disabled={o.busy} onClick={() => o.onRemind?.(r)} className={TAP_MD}>
      Send reminder
    </Button>
  )
}

function signInText(r: OverdueRow): string {
  return [
    r.lastSignInAt ? `Signed in ${formatTimestampDatePHT(r.lastSignInAt)}` : '',
    r.lastSeenAt ? `seen ${formatTimestampDatePHT(r.lastSeenAt)}` : '',
    r.status === 'never' ? neverSubmittedHint(r) : '',
  ].filter(Boolean).join(' · ')
}

export const overdueColumnsFor = (o: OverdueColumnOpts): RTColumn<OverdueRow>[] => [
  ...(o.bulk ? [{
    id: 'select', label: '', cardLabel: '', thClassName: 'w-10',
    render: (r: OverdueRow) => ticksFor(r) ? <RowTick id={r.id} kind={r.status} label={r.guardName ?? r.email} /> : null,
  }] : []),
  {
    id: 'guard', ...TIGHT, card: 'name', ...sortHead('Guard', 'guardName', o),
    render: (r) => (
      <div>
        <p><GuardName name={r.guardName ?? '—'} employeeId={r.employeeId} canView={o.canViewEmployees} className="font-medium" /></p>
        {r.email && <p className={cn(muted, wrapText)}>{r.email}</p>}
        {r.accountEmails.slice(1).map((e) => <p key={e} className={cn(muted, wrapText)}>{e} · linked account</p>)}
      </div>
    ),
    cardRender: (r) => (
      <span className="inline-flex flex-wrap items-center gap-2">
        {o.bulk && ticksFor(r) && <RowTick id={r.id} kind={r.status} label={r.guardName ?? r.email} />}
        <GuardName name={r.guardName ?? r.email} employeeId={r.employeeId} canView={o.canViewEmployees} />
        {r.accountEmails.length > 1 && <span className={muted}>{r.accountEmails.length} linked accounts</span>}
      </span>
    ),
  },
  { id: 'guard_code', ...TIGHT, card: 'code', ...sortHead('Guard code', 'guardCode', o), render: (r) => <span className="font-mono text-xs">{r.guardCode ?? '—'}</span> },
  {
    id: 'detachment', ...TIGHT, card: 'fact', ...sortHead('Detachment', 'detachmentName', o),
    render: (r) => r.detachmentName ?? '—',
    cardRender: (r) => `${r.detachmentName ?? 'No detachment'} · Last filed ${r.status === 'no_account' ? '—' : r.lastSubmittedAt ? formatTimestampDatePHT(r.lastSubmittedAt) : 'never'}`,
  },
  {
    id: 'last_filed', ...TIGHT, ...sortHead('Last filed', 'lastSubmittedAt', o), cardLabel: '', // on the phone it sits in the fact line
    render: (r) => <span className="whitespace-nowrap text-xs tabular-nums">{r.status === 'no_account' ? '—' : r.lastSubmittedAt ? formatTimestampDatePHT(r.lastSubmittedAt) : 'Never'}</span>,
  },
  {
    id: 'sign_in', ...TIGHT, label: 'Last signed in',
    render: (r) => {
      if (r.status === 'no_account') return <span className="text-xs text-muted-foreground">—</span>
      return (
        <div className="text-xs tabular-nums">
          {r.lastSignInAt && <p className="whitespace-nowrap"><PhtDate instant={r.lastSignInAt} /></p>}
          {r.lastSeenAt && <p className="text-muted-foreground">seen <span className="whitespace-nowrap"><PhtDate instant={r.lastSeenAt} /></span></p>}
          {r.status === 'never' && <p className="text-muted-foreground">{neverSubmittedHint(r)}</p>}
          {r.status !== 'never' && !r.lastSeenAt && <span className="text-muted-foreground">—</span>}
        </div>
      )
    },
    cardRender: (r) => (r.status === 'no_account' ? null : signInText(r) || null),
  },
  {
    id: 'days_overdue', ...TIGHT, ...sortHead('Days overdue', 'daysOverdue', o), cardLabel: '', // the state chip says it on the phone
    render: (r) => r.status === 'no_account'
      ? <span className="text-xs font-medium">{noAccountReasonText(r.noAccountReason)}</span>
      : r.daysOverdue !== null
      ? <span className="whitespace-nowrap text-xs font-medium text-warning-fg tabular-nums">{r.daysOverdue}d</span>
      : <span className="text-xs font-medium text-danger-fg">Never filed</span>,
  },
  {
    id: 'last_reminded', ...TIGHT, ...sortHead('Last reminded', 'lastNudgedAt', o),
    render: (r) => r.reminderCheckFailed
      ? <span className="text-xs text-warning-fg">Couldn&apos;t check</span>
      : r.lastNudgedAt
      ? (
        <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs tabular-nums">
          <PhtDate instant={r.lastNudgedAt} />
          {r.emailFailed && (
            <span title="Last reminder email failed" className="inline-flex text-danger-fg">
              <AlertTriangle aria-hidden="true" className="h-3.5 w-3.5" />
              <span className="sr-only">Last reminder email failed</span>
            </span>
          )}
        </span>
      )
      : <span className="text-xs text-muted-foreground">—</span>,
    // The table marks a failed reminder email on the date; the card has no such cell, so it says it in words.
    cardRender: (r) => (r.reminderCheckFailed
      ? "Couldn't check"
      : [r.lastNudgedAt ? formatTimestampDatePHT(r.lastNudgedAt) : '', r.emailFailed ? 'Last reminder email failed' : ''].filter(Boolean).join(' · ') || null),
  },
  // Card-only (the table shows the same facts inside the cells above).
  {
    id: 'state', label: 'Status', card: 'chip', tableHidden: true,
    render: (r) => r.status === 'no_account'
      ? <StatusChip tone="neutral">{r.noAccountReason === 'account_inactive' ? 'Login not active' : 'No login yet'}</StatusChip>
      : r.daysOverdue === null
      ? <StatusChip tone="danger">Never filed</StatusChip>
      : <StatusChip tone="warning">{r.daysOverdue} days overdue</StatusChip>,
  },
  {
    id: 'sign_in_chip', label: 'Sign-in', card: 'chip', tableHidden: true,
    render: (r) => r.status === 'never' ? <StatusChip tone="neutral">{neverSubmittedHint(r)}</StatusChip> : null,
  },
  {
    id: 'email_failed', label: 'Reminder email', tableHidden: true,
    render: (r) => (r.emailFailed && !r.reminderCheckFailed ? 'Last reminder email failed' : null),
  },
  // Width follows the buttons the row can show: "Send reminder" + "Action ···" need about 240px inside the px-2 cell; one alone fits 12rem.
  ...(o.canEdit || o.canViewEmployees ? [{
    id: 'actions', label: 'Actions', card: 'mainAction' as const, pinEnd: o.canEdit && o.canViewEmployees ? '16.5rem' : '12rem', align: 'right' as const, thClassName: 'px-2', tdClassName: 'px-2',
    render: (r: OverdueRow) => <div className="flex items-center justify-end gap-2">{remindButton(r, o)}{overdueMenu(r, o)}</div>,
    cardRender: (r: OverdueRow) => remindButton(r, o),
  }, { id: 'menu', label: 'Action menu', card: 'menu' as const, tableHidden: true, render: (r: OverdueRow) => overdueMenu(r, o) }] : []),
]

// ------------------------------------------------------------ submissions list

export const submissionColumnsFor = (o: NameLinkOpts & SortOpts): RTColumn<SubmissionRow>[] => [
  {
    id: 'submitted', card: 'fact', ...sortHead('Submitted', 'submittedAt', o),
    render: (r) => <span className="whitespace-nowrap"><PhtDate instant={r.submittedAt} /> <PhtTime value={r.submittedAt} /></span>,
    cardRender: (r) => <span>Submitted <PhtDate instant={r.submittedAt} /> <PhtTime value={r.submittedAt} /></span>,
  },
  // No sort on Employee / Guard code, deliberately: the tab is server-paginated over accessibility_reports and both fields come from an employees
  // fan-out that runs AFTER the page is sliced, so there is nothing to put in the ORDER BY (see SUBMISSIONS_SORT_COLUMN in lib/accessibility/loader.ts).
  {
    id: 'employee', label: 'Employee', card: 'name',
    render: (r) => (
      <div>
        <p><GuardName name={r.employeeName ?? '—'} employeeId={r.employeeId} canView={o.canViewEmployees} className="font-medium" stopClick /></p>
        {r.submitterEmail && <p className={muted}>via {r.submitterEmail}</p>}
      </div>
    ),
    cardRender: (r) => <GuardName name={r.employeeName ?? '—'} employeeId={r.employeeId} canView={o.canViewEmployees} />,
  },
  { id: 'guard_code', label: 'Guard code', card: 'code', render: (r) => <span className="font-mono text-xs">{r.guardCode ?? '—'}</span> },
  {
    id: 'supervisor_check', label: 'Supervisor check', card: 'chip',
    render: (r) => r.check ? <StatusChip tone={r.check.tone}>{r.check.label}</StatusChip> : <span className="text-xs text-muted-foreground">—</span>,
    cardRender: (r) => (r.check ? <StatusChip tone={r.check.tone}>{r.check.label}</StatusChip> : null),
  },
  {
    id: 'changed_fields', label: 'Changed fields',
    render: (r) => <span className={muted}>{r.changedFields.length > 0 ? r.changedFields.map(humanField).join(', ') : '—'}</span>,
    cardRender: (r) => (r.changedFields.length > 0 ? r.changedFields.map(humanField).join(', ') : null),
  },
  {
    id: 'view', label: 'Open', card: 'mainAction', pinEnd: '8rem', align: 'right', thClassName: 'px-2', tdClassName: 'px-2',
    render: (r) => (
      <Button asChild variant="outline" className={TAP_MD}>
        {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
        <Link href={`/dashboard/admin/deployment/accessibility/${r.id}`} onClick={(e) => e.stopPropagation()} aria-label={`Open report of ${r.employeeName ?? 'guard'}`}>Open report</Link>
      </Button>
    ),
  },
]

/** Where a submission row opens. */
export const submissionHref = (r: SubmissionRow) => `/dashboard/admin/deployment/accessibility/${r.id}`
