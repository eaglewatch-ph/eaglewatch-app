// Column definitions for the Accessibility "Travel grades" list, as ResponsiveTable columns: the table shows every column, the phone card takes
// name / code / chips / fact / main action / menu from the tagged ones and puts the rest in Details (the "working" included). Imported only by
// TravelTabClient, so the render functions never cross an RSC boundary.
import type { ReactNode } from 'react'
import Link from 'next/link'
import type { RTColumn } from '@/components/cards/responsive-table'
import { PhtDate } from '@/components/datetime/PhtDate'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { Button } from '@/components/ui/button'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { formatMinutes, type TravelGrade } from '@/lib/accessibility/travel-bands'
import { formatTenure } from '@/lib/accessibility/tenure'
import type { VerificationState } from '@/lib/accessibility/travel-verify'
import type { TravelRow } from '@/lib/accessibility/travel-loader'
import type { MobileSortOption } from '@/components/tables/MobileSortSelect'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { GuardName, muted, sortHead, type SortOpts } from './accessibility-columns'
import { RowTick } from '@/components/admin/list/bulk'

/** A grade is a status of one guard (good / middling / bad), so its chip uses the status tones; the letter always shows, colour is never alone. */
const GRADE_TONE: Record<TravelGrade, StatusTone> = { A: 'success', B: 'success', C: 'warning', D: 'warning', E: 'danger', F: 'danger' }

/** Where the final grade came from, in the words staff use. */
const SOURCE_LABEL: Record<TravelRow['gradeSource'], string> = { admin: 'admin-verified', claimed: 'guard says', computed: 'map says', none: '' }

export function GradeChip({ grade, title, withWord = false }: { grade: TravelGrade | null; title?: string; withWord?: boolean }) {
  if (!grade) return <span className={muted}>—</span>
  return <span title={title}><StatusChip tone={GRADE_TONE[grade]} className="tabular-nums">{withWord ? `Grade ${grade}` : grade}</StatusChip></span>
}

const VERIFICATION_META: Record<VerificationState, { label: string; tone: StatusTone }> = {
  admin_verified: { label: 'Admin-verified', tone: 'info' },
  flagged: { label: 'Travel time doubtful', tone: 'danger' },
  consistent: { label: 'Consistent', tone: 'success' },
  computed_only: { label: 'Map only', tone: 'neutral' },
  unverifiable: { label: "Can't check", tone: 'neutral' },
}

export function VerificationBadge({ state, detail }: { state: VerificationState; detail: string }) {
  const meta = VERIFICATION_META[state]
  return <span title={detail}><StatusChip tone={meta.tone}>{meta.label}</StatusChip></span>
}

/** The phone's Sort list: the same columns the table headers sort. Keys are the `?sort=` keys the headers write (page.tsx TRAVEL_SORT_FIELD). */
export const TRAVEL_SORT_OPTIONS: MobileSortOption[] = [
  { key: 'guardName', label: 'Guard', kind: 'text' }, { key: 'detachmentName', label: 'Detachment', kind: 'text' },
  { key: 'city', label: 'City', kind: 'text' }, { key: 'empStatus', label: 'Status', kind: 'text' },
  { key: 'claimedMinutes', label: 'Guard says', kind: 'number' }, { key: 'computedMinutes', label: 'Map says', kind: 'number' },
  { key: 'grade', label: 'Grade', kind: 'text' }, { key: 'verificationRank', label: 'Verification', kind: 'number' },
  { key: 'lastConfirmedAt', label: 'Last confirmed', kind: 'date' },
]

export type TravelColumnOpts = SortOpts & {
  /** The viewer may open HR profiles: the guard's name is a link only then. */
  canViewEmployees: boolean
  /** Select mode: a tick column on the table, a tick in front of the name on the phone (rows of a selectable section only). */
  bulk?: boolean
  onStatusClick?: (status: string) => void
  /** The main action + "Action ···" menu of a row (editors only; the page builds them, it owns every call and dialog). */
  actions?: { main: (r: TravelRow) => ReactNode; menu: (r: TravelRow) => ReactNode }
  /** Desktop only: which rows show their working under them, and the toggle. */
  expanded: ReadonlySet<string>
  onToggle: (id: string) => void
  /** The working's content for a row (the page owns the peer benchmark and tenure inputs). */
  working: (r: TravelRow) => ReactNode
}

const ticks = (r: TravelRow) => r.status === 'flagged' || r.status === 'ungraded'
const noGrade = <span className={muted}>No grade yet</span>
const claimText = (r: TravelRow) => (r.claimRaw ? `“${r.claimRaw}”` : 'no claim')
// A null distance means one end has no coordinates: name the end that is missing (the home first, as it is the one HR can fix).
const mapText = (r: TravelRow) => (r.km === null ? (!r.hasHomeCoords ? 'no home location' : !r.hasDetachmentCoords ? 'no detachment location' : 'no distance') : `${r.km} km · ${formatMinutes(r.computedMinutes)}${r.computedSource === 'routed' ? '' : ' (estimate)'}`)

export const workingId = (id: string) => `travel-working-${id}`

export function travelColumnsFor(o: TravelColumnOpts): RTColumn<TravelRow>[] {
  const gradeChip = (r: TravelRow) => (r.grade ? <GradeChip grade={r.grade} withWord title={`Final grade (${SOURCE_LABEL[r.gradeSource] || 'no grade yet'})`} /> : <StatusChip tone="neutral">No grade yet</StatusChip>)
  return [
    ...(o.bulk ? [{
      id: 'select', label: '', cardLabel: '', thClassName: 'w-10',
      render: (r: TravelRow) => (ticks(r) ? <RowTick id={r.id} kind={r.status} label={r.guardName ?? 'guard'} /> : null),
    }] : []),
    {
      id: 'guard', card: 'name', ...sortHead('Guard', 'guardName', o),
      render: (r) => <GuardName name={r.guardName ?? '—'} employeeId={r.id} canView={o.canViewEmployees} className="font-medium" />,
      cardRender: (r) => (
        <span className="inline-flex flex-wrap items-center gap-2">
          {o.bulk && ticks(r) && <RowTick id={r.id} kind={r.status} label={r.guardName ?? 'guard'} />}
          <GuardName name={r.guardName ?? '—'} employeeId={r.id} canView={o.canViewEmployees} />
        </span>
      ),
    },
    { id: 'guard_code', label: 'Guard code', card: 'code', render: (r) => <span className="font-mono text-xs">{r.guardCode ?? '—'}</span> },
    {
      id: 'detachment', card: 'fact', ...sortHead('Detachment', 'detachmentName', o),
      render: (r) => <span className="break-words">{r.detachmentName ?? '—'}</span>,
      cardRender: (r) => [r.detachmentName ?? 'No detachment', r.city].filter(Boolean).join(' · '),
    },
    { id: 'city', ...sortHead('City', 'city', o), cardLabel: '', render: (r) => <span className={muted}>{r.city ?? '—'}</span> }, // on the phone it sits in the fact line
    {
      id: 'emp_status', ...sortHead('Status', 'empStatus', o),
      render: (r) => (r.empStatus
        ? <EmployeeStatusPill status={r.empStatus} onClick={o.onStatusClick ? () => o.onStatusClick!(r.empStatus as string) : undefined} title="Filter by this status" />
        : <span className={muted}>—</span>),
    },
    {
      id: 'guard_says', ...sortHead('Guard says', 'claimedMinutes', o),
      render: (r) => (
        <div className="flex items-center gap-1.5">
          <GradeChip grade={r.claimedGrade} title="Grade implied by the guard's own travel time" />
          <span className={cn(muted, 'tabular-nums')}>{claimText(r)}</span>
        </div>
      ),
      cardRender: (r) => `${r.claimedGrade ? `${r.claimedGrade} · ` : ''}${claimText(r)}`,
    },
    {
      id: 'map_says', ...sortHead('Map says', 'computedMinutes', o),
      render: (r) => (
        <div className="flex flex-wrap items-center gap-1.5">
          <GradeChip grade={r.computedGrade} title="Grade implied by the map's travel time" />
          <span className={cn(muted, 'tabular-nums')}>{mapText(r)}</span>
          {r.computedSource === 'routed' && <span title="Google road route with a congestion factor, not a straight-line estimate"><StatusChip tone="info">Road route</StatusChip></span>}
        </div>
      ),
      cardRender: (r) => `${r.computedGrade ? `${r.computedGrade} · ` : ''}${mapText(r)}${r.computedSource === 'routed' ? ' · road route' : ''}`,
    },
    {
      id: 'grade', card: 'chip', ...sortHead('Grade', 'grade', o),
      render: (r) => (
        <div className="flex items-center gap-1.5">
          {r.grade ? <GradeChip grade={r.grade} title={`Final grade (${SOURCE_LABEL[r.gradeSource] || 'no grade yet'})`} /> : noGrade}
          {r.gradeSource !== 'none' && <span className={muted}>{SOURCE_LABEL[r.gradeSource]}</span>}
        </div>
      ),
      cardRender: gradeChip,
    },
    {
      id: 'verification', card: 'chip', ...sortHead('Verification', 'verificationRank', o),
      render: (r) => <VerificationBadge state={r.verification} detail={r.verificationDetail} />,
    },
    {
      id: 'last_confirmed', ...sortHead('Last confirmed', 'lastConfirmedAt', o),
      render: (r) => <span className={muted}>{r.lastConfirmedAt ? <PhtDate instant={r.lastConfirmedAt} /> : 'Never'}</span>,
    },
    // Desktop: a toggle under the row (the working opens in a row of its own). Phone: the working itself, inside the card's Details.
    {
      id: 'working', label: 'Details', cardLabel: 'How the grade was worked out',
      render: (r) => {
        const open = o.expanded.has(r.id)
        return (
          <Button type="button" variant="ghost" className={TAP_MD} aria-expanded={open} aria-controls={open ? workingId(r.id) : undefined}
            aria-label={`${open ? 'Hide' : 'Show'} details for ${r.guardName ?? 'guard'}`} onClick={() => o.onToggle(r.id)}>
            {open ? 'Hide' : 'Show'}
          </Button>
        )
      },
      cardRender: (r) => o.working(r),
    },
    ...(o.actions ? [{
      id: 'actions', label: 'Actions', card: 'mainAction' as const, pinEnd: '19rem', align: 'right' as const, thClassName: 'px-2', tdClassName: 'px-2',
      render: (r: TravelRow) => <div className="flex items-center justify-end gap-2">{o.actions!.main(r)}{o.actions!.menu(r)}</div>,
      cardRender: (r: TravelRow) => o.actions!.main(r),
    }, { id: 'menu', label: 'Action menu', card: 'menu' as const, tableHidden: true, render: (r: TravelRow) => o.actions!.menu(r) }] : []),
  ]
}

function Item({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 md:flex-row md:gap-2">
      <dt className="text-muted-foreground md:w-40 md:shrink-0">{label}</dt>
      <dd className="min-w-0 flex-1 break-words text-foreground">{children}</dd>
    </div>
  )
}

/**
 * The "working" of a row: every input behind the verdict, plus the peer benchmark and the lateness cross-link. Reachable by keyboard and touch
 * (a Details button on both layouts), never hover-only.
 */
export function TravelWorking({ row, peer, atSiteSince, today }: {
  row: TravelRow
  peer: { cityPeerCount: number; cityPeerMedianMinutes: number | null } | null
  atSiteSince: string | null
  today: string
}) {
  const link = cn(TAP_MD, 'inline-flex items-center md:inline whitespace-nowrap text-link hover:underline')
  const routed = row.computedSource === 'routed'
  return (
    <div className="grid gap-4 py-2 text-xs md:grid-cols-2">
      <dl className="space-y-1">
        <Item label="What the guard wrote"><span className="font-mono">{row.claimRaw ?? '—'}</span></Item>
        <Item label="Guard's travel time"><span className="tabular-nums">{formatMinutes(row.claimedMinutes)}</span></Item>
        <Item label="Home address">{row.guardAddress ?? '—'}</Item>
        <Item label="Detachment address">
          {row.detachmentAddress ?? '—'}
          {row.detachmentId && (
            <>
              {' · '}
              <Link href={`/dashboard/admin/clients/detachments?view=map&lens=workforce&focus=${row.detachmentId}`} className={link}>View on map →</Link>
            </>
          )}
        </Item>
        <Item label={routed ? 'Road distance' : 'Straight distance'}><span className="tabular-nums">{row.km === null ? '—' : `${row.km} km`}</span></Item>
        <Item label={routed ? 'Road time, one way' : 'Map estimate, one way'}>
          <span className="tabular-nums">{formatMinutes(row.computedMinutes)}</span>
          {row.routePreviewUrl && (
            <>
              {' · '}
              <a href={row.routePreviewUrl} target="_blank" rel="noopener noreferrer" className={link}
                title="Opens Google Maps directions between the two pins: a road-route check on the straight-line estimate">
                Road route ↗
              </a>
            </>
          )}
        </Item>
        <Item label="Home location">{row.homePrecision ?? 'not on the map yet'}</Item>
        <Item label="Transport">{row.transportModes.join(', ') || '—'}</Item>
        <Item label="Tenure in Eaglewatch">
          {formatTenure(row.startDate, today) ?? '—'}
          {row.startDate && <span className="text-muted-foreground"> (since {row.startDate})</span>}
        </Item>
        <Item label="At this detachment">
          {atSiteSince
            ? <>{formatTenure(atSiteSince, today) ?? '—'}<span className="text-muted-foreground"> (since {atSiteSince})</span></>
            : <span title="No movement record places this guard here: the posting predates the movement log, so the real time here is at least this long">— predates movement records</span>}
        </Item>
      </dl>

      <div className="space-y-2">
        <p className="text-muted-foreground">{row.verificationDetail}</p>
        {peer && peer.cityPeerCount >= 3 && (
          <p className="rounded border bg-muted/40 p-2 text-muted-foreground">
            <span className="font-medium text-foreground">Peer benchmark:</span>{' '}
            {peer.cityPeerCount} guards from {row.city} at this detachment say a median of <span className="tabular-nums">{formatMinutes(peer.cityPeerMedianMinutes)}</span>.
            <span className="block">Context only. It never changes the grade.</span>
          </p>
        )}
        <Link href={`/dashboard/admin/human-resources/employees/${row.id}?tab=deviations`} className={cn(TAP_MD, 'inline-block text-link hover:underline')}>
          View this guard&apos;s attendance deviations →
        </Link>
        {(row.status === 'flagged' || row.grade === 'E' || row.grade === 'F') && (
          <Link href={`/dashboard/admin/human-resources/fit?employeeId=${row.id}`} className={cn(TAP_MD, 'inline-block text-link hover:underline')}>
            Suggest better placements →
          </Link>
        )}
      </div>
    </div>
  )
}
