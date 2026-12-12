import Link from 'next/link'
import type { ColumnDef, MobileFieldsConfig, StatusTaxonomyEntry } from '@/components/admin/queue-page/types'
import EmployeeRowActions from './EmployeeRowActions'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import ArrivalChip from '@/components/arrival-soundoff/ArrivalChip'
import { EMPLOYEE_TIERS } from '@/lib/employees/tiers'
import type { EmployeeStatus, EmployeeType } from '@/types/master-lists'
import { daysToYears } from '@/lib/experience/experience'
import { OUTSIDE_YEARS_DISPLAY_MIN } from '@/lib/experience/constants'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const AVATAR_PALETTES = [
  { bg: 'bg-blue-100',   text: 'text-blue-700'   },
  { bg: 'bg-purple-100', text: 'text-purple-700'  },
  { bg: 'bg-green-100',  text: 'text-green-700'   },
  { bg: 'bg-orange-100', text: 'text-orange-700'  },
  { bg: 'bg-rose-100',   text: 'text-rose-700'    },
  { bg: 'bg-teal-100',   text: 'text-teal-700'    },
  { bg: 'bg-amber-100',  text: 'text-amber-700'   },
  { bg: 'bg-indigo-100', text: 'text-indigo-700'  },
]

function initials(name: string | null): string {
  if (!name) return '?'
  const trimmed = name.trim()
  // Filipino format: "LastName, FirstName MI." → last-name initial + first-name initial
  const commaIdx = trimmed.indexOf(',')
  if (commaIdx > 0) {
    const lastName = trimmed.slice(0, commaIdx).trim()
    const firstName = trimmed.slice(commaIdx + 1).trim().split(/\s+/)[0] ?? ''
    if (lastName && firstName) return (lastName[0]! + firstName[0]!).toUpperCase()
  }
  const parts = trimmed.split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0][0]!.toUpperCase()
  return (parts[0][0]! + parts[parts.length - 1][0]!).toUpperCase()
}

function avatarPalette(name: string | null): { bg: string; text: string } {
  const code = (name ?? '').charCodeAt(0) || 0
  return AVATAR_PALETTES[code % AVATAR_PALETTES.length]
}

export function StatusPill({ status, noticeSequence }: { status: EmployeeStatus; noticeSequence?: number | null }) {
  return <EmployeeStatusPill status={status} noticeSequence={noticeSequence ?? undefined} />
}

function formatDate(d: string | null): string {
  if (!d) return '—'
  // Noon-UTC anchor keeps the calendar day stable in either zone (no #418).
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' })
}

/** Flat serializable row passed Server → Client. */
export type EmployeeRow = {
  id: string
  full_name: string | null
  guard_code: string | null
  previous_guard_codes: string[] | null
  rehiredAwol?: boolean
  /** At least one EXPIRED medical doc (APE or Chest PA), non-terminal only. */
  medicalExpired?: boolean
  employee_type: EmployeeType
  /** Guard's role/position label (e.g. "Security Guard", "Detachment Commander").
   *  Used as guard_position when opening the quick-file modal. */
  position: string | null
  status: EmployeeStatus
  is_non_confirming: boolean
  start_date: string | null
  end_date: string | null
  detachment_id: string | null
  awol_notice_sequence: number | null
  detachment_name: string | null
  arrivalOverlay?: import('@/lib/deployment-soundoff/overlay').ArrivalOverlay | null
  /** EW experience in days (guard-only; null for non-guards / no data). */
  experienceEwDays?: number | null
  experienceOutsideDays?: number | null
  experienceHasStart?: boolean
  /** Ranked search only (ungrouped view): an "Exact code match" label row sits above this row. */
  searchExactLabel?: boolean
  /** Ranked search only: a terminal divider row sits above this row; the value is the whole-result count behind it. */
  searchTerminalDivider?: number
  /** Ranked search only: this row's own status is Permanently Inactive, so it renders muted. */
  searchMuted?: boolean
}

/** The guard's detachment, linked to the detachment page when known. Shared by
 *  the desktop column + the mobile card footer so the link stays consistent. */
function DetachmentCell({ row }: { row: EmployeeRow }) {
  if (!row.detachment_name) return <span className="text-gray-400">—</span>
  if (!row.detachment_id) return <span className="text-gray-600">{row.detachment_name}</span>
  return (
    <Link
      href={`/dashboard/admin/clients/detachments/${row.detachment_id}`}
      className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:text-blue-900 hover:underline')}
    >
      {row.detachment_name}
    </Link>
  )
}

/** Flat mode → one section ('all'); grouped mode → 4 tier sections (terminal
 *  default-collapsed). The shell renders the server-assigned rows per section. */
export function buildEmployeeTaxonomy(grouped: boolean): StatusTaxonomyEntry[] {
  if (!grouped) return [{ id: 'all', label: 'Employees', tone: 'info' }]
  return EMPLOYEE_TIERS.map((t) => ({
    id: t.id,
    label: t.label,
    tone: t.tone,
    defaultCollapsed: t.terminal === true,
    selectable: t.terminal !== true,   // terminal tier rows are never bulk-selectable
  }))
}

/** EW years primary, "+X out" only when outside years clear the display
 *  floor, "unknown" when the guard has no usable start date, "—" for
 *  non-guards (no experience row at all). Shared by the desktop column and
 *  the mobile card body. */
function ExperienceCell({ row }: { row: EmployeeRow }) {
  if (row.experienceHasStart === false) return <span className="text-gray-400" title="No usable start date">unknown</span>
  if (row.experienceEwDays == null) return <span className="text-gray-300">—</span>
  const ew = daysToYears(row.experienceEwDays)
  const out = row.experienceOutsideDays ? daysToYears(row.experienceOutsideDays) : 0
  return (
    <span className="tabular-nums whitespace-nowrap">
      {ew.toFixed(1)} yrs
      {out >= OUTSIDE_YEARS_DISPLAY_MIN && <span className="ml-1 text-xs text-gray-400">+{out.toFixed(1)} out</span>}
    </span>
  )
}

type BuildOpts = { canEdit: boolean; canFileMovement: boolean }

export function buildEmployeeColumns({ canEdit, canFileMovement }: BuildOpts): ColumnDef<EmployeeRow>[] {
  const cols: ColumnDef<EmployeeRow>[] = [
    { id: 'status', label: 'Status', render: (r) => (
      <span className="inline-flex items-center gap-1.5 flex-wrap">
        <StatusPill status={r.status} noticeSequence={r.awol_notice_sequence} />
        <ArrivalChip overlay={r.arrivalOverlay} currentDetachmentId={r.detachment_id} />
      </span>
    ) },
    {
      id: 'name',
      label: 'Guard Name',
      render: (r) => {
        const pal = avatarPalette(r.full_name)
        return (
          <span className="inline-flex items-center gap-2.5 min-w-0">
            <span className={`flex-shrink-0 w-8 h-8 rounded-full flex items-center justify-center text-xs font-semibold ${pal.bg} ${pal.text}`}>
              {initials(r.full_name)}
            </span>
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-[11px] text-gray-500 font-mono mb-0.5">
                {r.guard_code ?? '—'}
                {r.previous_guard_codes && r.previous_guard_codes.length > 0 && (
                  <span
                    className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-gray-200 text-[9px] font-bold text-gray-600 cursor-default"
                    title={`Prior employment codes: ${r.previous_guard_codes.join(', ')}`}
                  >P</span>
                )}
                {r.rehiredAwol && (
                  <span
                    className="inline-flex items-center justify-center px-1 h-4 rounded-full bg-amber-100 text-[9px] font-bold text-amber-700 cursor-default"
                    title="Rehired after permanent AWOL — check the profile's AWOL history"
                  >AWOL</span>
                )}
                {r.medicalExpired && (
                  <span
                    className="inline-flex items-center justify-center px-1 h-4 rounded-full bg-red-100 text-[9px] font-bold text-red-700 cursor-default"
                    title="Annual Physical Exam or Chest X-Ray has expired — open Documents & Expiries on the profile"
                  >MED</span>
                )}
                {r.employee_type && (
                  <><span className="text-gray-300">·</span>
                  <span className="px-1.5 py-px bg-gray-100 text-gray-600 rounded text-[10px] font-sans">{r.employee_type}</span></>
                )}
              </span>
              <span className="block">
                <Link href={`/dashboard/admin/human-resources/employees/${r.id}`}
                  className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:text-blue-900 hover:underline font-medium text-sm')}>
                  {r.full_name ?? '—'}
                </Link>
                {r.is_non_confirming && (
                  <span className="ml-2 text-xs px-2 py-0.5 bg-yellow-100 text-yellow-800 rounded-full">Non-Confirming</span>
                )}
              </span>
            </span>
          </span>
        )
      },
    },
    { id: 'detachment', label: 'Detachment', className: 'text-xs', render: (r) => <DetachmentCell row={r} /> },
    { id: 'start_date', label: 'Start Date', className: 'text-gray-600 whitespace-nowrap', render: (r) => formatDate(r.start_date) },
    { id: 'end_date', label: 'End Date', className: 'text-gray-600 whitespace-nowrap', render: (r) => formatDate(r.end_date) },
    { id: 'experience', label: 'Experience', className: 'text-gray-700',
      sortable: { key: 'experience', kind: 'number' },
      render: (r) => <ExperienceCell row={r} /> },
  ]
  cols.push({
    id: 'actions',
    label: '',
    thClassName: 'text-right',
    className: 'text-right',
    render: (r) => (
      <EmployeeRowActions
        row={r}
        canEdit={canEdit}
        canFileMovement={canFileMovement}
      />
    ),
  })
  return cols
}

export const employeeMobileFields: MobileFieldsConfig<EmployeeRow> = {
  primary: (r) => (
    <Link href={`/dashboard/admin/human-resources/employees/${r.id}`} className={cn(TAP_MD, 'inline-flex items-center font-medium text-blue-700')}>
      {r.full_name ?? '—'}
    </Link>
  ),
  secondary: (r) => (
    <span className="text-xs text-gray-500 font-mono">{r.guard_code ?? '—'}</span>
  ),
  body: (r) => (
    <div className="flex flex-wrap items-center gap-2">
      <StatusPill status={r.status} noticeSequence={r.awol_notice_sequence} />
      <ArrivalChip overlay={r.arrivalOverlay} currentDetachmentId={r.detachment_id} />
      {r.is_non_confirming && (
        <span className="text-[10px] px-2 py-0.5 bg-yellow-100 text-yellow-800 rounded-full">Non-Confirming</span>
      )}
      {/* The desktop name column carries AWOL + MED badges; the card view was
          dropping both, so a phone user filtering on either facet saw rows with
          no visible reason for matching. Same markers, card-sized. */}
      {r.rehiredAwol && (
        <span
          className="text-[10px] px-2 py-0.5 bg-amber-100 text-amber-700 rounded-full font-medium"
          title="Rehired after permanent AWOL — check the profile's AWOL history"
        >AWOL</span>
      )}
      {r.medicalExpired && (
        <span
          className="text-[10px] px-2 py-0.5 bg-red-100 text-red-700 rounded-full font-medium"
          title="Annual Physical Exam or Chest X-Ray has expired"
        >Medical expired</span>
      )}
      <span className="text-xs text-gray-500"><ExperienceCell row={r} /></span>
    </div>
  ),
  footer: (r) => <DetachmentCell row={r} />,
}
