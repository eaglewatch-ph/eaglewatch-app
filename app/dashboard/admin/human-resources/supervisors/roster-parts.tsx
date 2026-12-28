// What the Supervisors and Security Assistants roster tables both draw: cell classes, small cells and the region row.
import type { ReactNode } from 'react'
import Link from 'next/link'
import { Phone } from 'lucide-react'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhoneNumber } from '@/components/PhoneNumber'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { StatusChip } from '@/components/ui/status-chip'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { EmployeeStatus } from '@/types/master-lists'

// Pinned cells: opaque, with a soft shadow on the side the other columns scroll under.
export const PIN_START_TD = 'sticky left-0 z-[1] bg-inherit shadow-[6px_0_6px_-6px_rgba(0,0,0,0.12)]'
export const PIN_START_TH = 'sticky left-0 z-10 !shadow-[inset_0_-1px_0_hsl(var(--border)),6px_0_6px_-6px_rgba(0,0,0,0.12)]'
export const PIN_END_TD = 'sticky right-0 z-[1] bg-inherit shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.12)]'
export const PIN_END_TH = 'sticky right-0 z-10 !shadow-[inset_0_-1px_0_hsl(var(--border)),-6px_0_6px_-6px_rgba(0,0,0,0.12)]'
export const TD = 'px-3 py-1.5'
export const TD_TEXT = 'px-3 py-1.5 text-xs whitespace-nowrap tabular-nums'
export const TD_MONEY = 'px-3 py-1.5 text-right text-xs whitespace-nowrap tabular-nums'

// The table's scroll frame, and its header: two 36 px rows that the region rows stick under.
export const GRID_FRAME = 'max-h-[75dvh] overflow-y-auto overscroll-contain rounded-lg border bg-card'
export const THEAD = 'sticky top-0 z-30 text-xs text-muted-foreground [&_th]:bg-muted [&_th]:px-3 [&_th]:font-semibold [&_th]:whitespace-nowrap [&_th]:shadow-[inset_0_-1px_0_hsl(var(--border))]'

export const dash = <span className="text-muted-foreground">—</span>

export const day = (ymd: string | null): ReactNode => (ymd ? <PhtDate ymd={ymd} /> : null)

/** The person's number in a card's Details. */
export const contactDetail = (contact: string | null): ReactNode =>
  contact ? <PhoneNumber value={contact} compact className="[&_a]:inline-flex [&_a]:min-h-[44px] [&_a]:items-center" /> : null

export function nameLink({ employeeId, name, nonConfirming }: { employeeId: string; name: string | null; nonConfirming: boolean }): ReactNode {
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Link
        href={`/dashboard/admin/human-resources/employees/${employeeId}`}
        className={cn(TAP_MD, 'inline-flex items-center break-words font-medium hover:underline')}
      >
        {name ?? '—'}
      </Link>
      {nonConfirming && <StatusChip tone="warning" icon="attention">Non-confirming</StatusChip>}
    </span>
  )
}

export const statusPill = ({ status, noticeNumber }: { status: EmployeeStatus; noticeNumber: number | null }) =>
  <EmployeeStatusPill status={status} noticeSequence={noticeNumber ?? undefined} />

export function detachmentLinks(detachments: { id: string; name: string }[]): ReactNode {
  return detachments.map((d) => (
    <Link
      key={d.id}
      href={`/dashboard/admin/clients/detachments/${d.id}`}
      className={cn(TAP_MD, 'inline-flex items-center break-words text-xs font-semibold text-link hover:underline')}
    >
      {d.name}
    </Link>
  ))
}

export function siteContacts(contacts: string[]): ReactNode {
  if (contacts.length === 0) return null
  return (
    <span className="flex flex-col gap-0.5 text-xs text-muted-foreground">
      {contacts.map((c) => (
        <span key={c} className="flex items-center gap-1">
          <Phone className="size-3 shrink-0" aria-hidden="true" />
          <span className="tabular-nums">{c}</span>
          <span className="sr-only">Site contact number</span>
        </span>
      ))}
    </span>
  )
}

export function HeaderCell({ children, rowSpan = 2, className, title }: { children: ReactNode; rowSpan?: number; className?: string; title?: string }) {
  return (
    <th scope="col" rowSpan={rowSpan} title={title} className={cn('text-left', className)}>
      {children}
    </th>
  )
}

/** A region's row, stuck under two 36 px header rows (top-[72px]). */
export function RegionRow({ section, colSpan }: { section: string; colSpan: number }) {
  return (
    <tr>
      <th scope="colgroup" colSpan={colSpan} className="sticky top-[72px] z-20 border-y-2 bg-muted px-3 py-1.5 text-left text-xs font-bold">
        <span className="sticky left-3 inline-block">{section}</span>
      </th>
    </tr>
  )
}
