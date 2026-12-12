'use client'

// Address-completeness report (AWOL PR6 Part A): summary strip, address-status pills,
// search, a ResponsiveTable list (phone cards + per-field ✓/✗ table), 50/page client paging
// (PaginationFooter), per-row Edit address (shared AddressEditDialog) + Copy case link, CSV
// export + template download.

import { useMemo, useState } from 'react'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { Check, X, Download, FileDown, Link as LinkIcon } from 'lucide-react'
import { addressTier, type AddressTier } from '@/lib/awol/address-complete'
import AddressEditDialog, { type MailingAddress } from '@/components/awol/AddressEditDialog'
import { copyAppLink } from '@/components/CopyLinkButton'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type AddressReportRow = {
  caseId: string
  employeeId: string
  name: string
  guardCode: string
  detachment: string
  caseState: 'review' | 'active'
  sequence: number
  street: string | null
  barangay: string | null
  city: string | null
  postal: string | null
  /** Bounced tier (PR8b): the case's latest sent notice is unresolved-returned
   *  or was written off (acknowledged) on this open case — orthogonal to
   *  address completeness (spec §9); a bounced address can still be "complete". */
  bounced: boolean
  bounceInfo: { noticeId: string; returnedAt: string | null; reason: string | null } | null
}

const PAGE_SIZE = 50
const BASE = '/dashboard/admin/deployment/awol-notices'

type TierFilter = 'all' | AddressTier | 'bounced'

const TIER_BADGE: Record<AddressTier, { label: string; tone: StatusTone }> = {
  complete: { label: 'Complete', tone: 'success' },
  partial: { label: 'Incomplete', tone: 'warning' },
  blank: { label: 'No address', tone: 'danger' },
}

// Same pressed-pill look as the Tabs (RenewalsQueueClient / RecordsFilterBox).
const PILL_GROUP = 'flex flex-wrap items-center gap-2 md:gap-1 rounded-lg bg-muted p-[3px] text-muted-foreground'
const pillClass = (pressed: boolean) => cn(
  'inline-flex items-center justify-center rounded-md border border-transparent px-3 py-1 text-xs font-medium whitespace-nowrap transition-all',
  'focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
  pressed ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:text-foreground',
)

function tierOf(r: AddressReportRow): AddressTier {
  return addressTier({
    address_street: r.street,
    address_barangay: r.barangay,
    address_city: r.city,
    address_postal_code: r.postal,
  })
}

/** The main button's label wraps and the tap target stays 44 px on a phone; in the table's pinned Actions cell the button shrinks and wraps
 *  instead of running past the cell. */
const MAIN_WRAP = cn(TAP_MD, 'h-auto whitespace-normal py-2 text-center md:min-h-9 md:min-w-0 md:shrink md:py-1')
/** Below `sm` the card's action row (ListCard: main | Action ··· | Details) wraps and the main button takes its own full-width row above
 *  Action / Details, as on AWOL Resolved. Reaches into ListCard's row by the `data-main-action` mark, so the shared component is untouched. */
const MAIN_OWN_ROW = 'max-sm:[&>div:has([data-main-action])]:flex-wrap max-sm:[&>div:has([data-main-action])>div:first-child]:basis-full'

function FieldChip({ present, label }: { present: boolean; label: string }) {
  return (
    <span
      title={label}
      className={cn(
        'inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-xs font-medium',
        present ? 'bg-success-bg text-success-fg' : 'bg-muted text-muted-foreground',
      )}
    >
      {present ? <Check className="h-3 w-3" aria-hidden="true" /> : <X className="h-3 w-3" aria-hidden="true" />}
      {label}
      <span className="sr-only">{present ? ': present' : ': missing'}</span>
    </span>
  )
}

function casePath(r: AddressReportRow): string {
  return r.caseState === 'review' ? `${BASE}?employeeId=${r.employeeId}` : `${BASE}/active?employeeId=${r.employeeId}`
}

/** The "Action ···" menu: Copy case link (every viewer). Edit address is the row's main button. */
function RowMenu({ row }: { row: AddressReportRow }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" aria-label={`Action ··· for ${row.name}`} className={TAP_MD}>
          Action ···
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuItem onClick={() => copyAppLink(casePath(row), 'Case link')}>
          <LinkIcon className="mr-2 size-3.5" aria-hidden="true" />
          Copy case link
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export default function AddressesClient({ rows, canEdit }: {
  rows: AddressReportRow[]
  /** Deployment edit right: false hides the per-row Edit address button. */
  canEdit: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [q, setQ] = useState('')
  const [tier, setTier] = useState<TierFilter>('all')
  const [page, setPage] = useState(1)
  const [editRow, setEditRow] = useState<AddressReportRow | null>(null)
  // Closes only the very opening (the copy made when the pencil is clicked, so reopening the same guard is a new opening) that was handed it: the dialog closes after an awaited save (and its Cancel stays enabled
  // meanwhile), by which time the officer may have opened another guard's dialog, which "clear whatever is open" would discard with its typed input.
  const closeEdit = (opened: AddressReportRow) => () => setEditRow((cur) => (cur === opened ? null : cur))

  const tiered = useMemo(() => rows.map((r) => ({ ...r, tier: tierOf(r) })), [rows])

  const searched = useMemo(() => {
    const needle = q.trim().toLowerCase()
    if (!needle) return tiered
    return tiered.filter(
      (r) => r.name.toLowerCase().includes(needle) || r.guardCode.toLowerCase().includes(needle),
    )
  }, [tiered, q])

  const counts = useMemo(() => {
    const c = { all: searched.length, complete: 0, partial: 0, blank: 0, bounced: 0 }
    for (const r of searched) {
      c[r.tier]++
      if (r.bounced) c.bounced++
    }
    return c
  }, [searched])

  const filtered = useMemo(() => {
    if (tier === 'all') return searched
    if (tier === 'bounced') return searched.filter((r) => r.bounced)
    return searched.filter((r) => r.tier === tier)
  }, [searched, tier])

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const currentPage = Math.min(page, totalPages)
  const pageRows = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE)

  const pctMailable = rows.length
    ? Math.round((tiered.filter((r) => r.tier === 'complete').length / rows.length) * 100)
    : 0

  const exportHref = `${BASE}/addresses/export?tier=${tier}&q=${encodeURIComponent(q.trim())}`

  function downloadTemplate() {
    // Constant string — headers exactly match what the importer accepts.
    const template =
      'guard_code,full_name,address_street,address_barangay,address_city,address_postal_code\r\n' +
      'GC-0001,DELA TITO NENE,123 Sampaguita St,Barangay Poblacion,Quezon City,1100\r\n'
    const blob = new Blob([template], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'awol-address-import-template.csv'
    a.click()
    URL.revokeObjectURL(url)
  }

  const FILTERS: { key: TierFilter; label: string }[] = [
    { key: 'all', label: 'All' },
    { key: 'complete', label: TIER_BADGE.complete.label },
    { key: 'partial', label: TIER_BADGE.partial.label },
    { key: 'blank', label: TIER_BADGE.blank.label },
    { key: 'bounced', label: 'Letter returned' },
  ]

  /** The row's main button (editors only); the same one in the table's Actions cell and on the phone card. */
  const mainButton = (r: AddressReportRow) => (canEdit ? (
    <Button
      type="button"
      aria-label={`Edit address for ${r.name}`}
      data-main-action
      onClick={() => setEditRow({ ...r })}
      className={MAIN_WRAP}
    >
      Edit address
    </Button>
  ) : null)

  const addressChips = (r: (typeof pageRows)[number]) => (
    <span className="inline-flex flex-wrap items-center gap-1">
      <StatusChip tone={TIER_BADGE[r.tier].tone}>{TIER_BADGE[r.tier].label}</StatusChip>
      {r.bounced && <StatusChip tone="danger">Letter returned</StatusChip>}
    </span>
  )
  const caseText = (r: AddressReportRow) => (r.caseState === 'review' ? 'Review' : `Active, letter ${r.sequence}`)

  // Every table column stays; the phone card takes name / code / chips / fact / main action / menu from the tagged ones and puts the rest in Details.
  const columns: RTColumn<(typeof pageRows)[number]>[] = [
    {
      id: 'guard', label: 'Guard', card: 'name', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => (
        <div>
          <div className="font-medium text-foreground">{r.name}</div>
          <div className="text-xs text-muted-foreground">{r.guardCode}</div>
        </div>
      ),
      cardRender: (r) => r.name,
    },
    { id: 'code', label: 'Guard code', card: 'code', tableHidden: true, render: (r) => r.guardCode },
    { id: 'detachment', label: 'Detachment', card: 'hidden', thClassName: 'px-2', tdClassName: 'px-2', render: (r) => <span className="text-muted-foreground">{r.detachment}</span> },
    { id: 'case', label: 'Case', card: 'hidden', thClassName: 'px-2', tdClassName: 'px-2', render: (r) => <span className="text-muted-foreground">{r.caseState === 'review' ? 'Review' : `Active · notice ${r.sequence}`}</span> },
    {
      id: 'fields', label: 'Fields', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => (
        <div className="flex flex-wrap gap-1">
          <FieldChip present={!!r.street?.trim()} label="street" />
          <FieldChip present={!!r.barangay?.trim()} label="barangay" />
          <FieldChip present={!!r.city?.trim()} label="city" />
          <FieldChip present={!!r.postal?.trim()} label="postal" />
        </div>
      ),
    },
    { id: 'address', label: 'Address', card: 'hidden', thClassName: 'px-2', tdClassName: 'px-2', render: addressChips },
    // Card-only: the address status and the returned-letter chip are the two chips on the card's front (the table shows both in its Address cell).
    { id: 'chip-1', label: 'Address', card: 'chip', tableHidden: true, render: (r) => <StatusChip tone={TIER_BADGE[r.tier].tone}>{TIER_BADGE[r.tier].label}</StatusChip> },
    { id: 'chip-2', label: 'Letter returned', card: 'chip', tableHidden: true, render: (r) => (r.bounced ? <StatusChip tone="danger">Letter returned</StatusChip> : null) },
    { id: 'fact', label: 'Case', card: 'fact', tableHidden: true, render: (r) => `${r.detachment} · ${caseText(r)}` },
    // Pinned right when the table scrolls sideways (owner 2026-12-05); 14rem holds "Edit address" + "Action ···" and their gap.
    {
      id: 'actions', label: 'Actions', card: 'mainAction', pinEnd: '14rem', align: 'right', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => <div className="flex items-center justify-end gap-2">{mainButton(r)}<RowMenu row={r} /></div>,
      cardRender: mainButton,
    },
    { id: 'menu', label: 'Action menu', card: 'menu', tableHidden: true, render: (r) => <RowMenu row={r} /> },
  ]

  return (
    <section className="mb-8 space-y-3">
      {/* Summary strip */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
        <span className="font-semibold text-foreground">{rows.length} guards with open cases</span>
        <span className="text-success-fg">{tiered.filter((r) => r.tier === 'complete').length} complete</span>
        <span className="text-warning-fg">{tiered.filter((r) => r.tier === 'partial').length} incomplete</span>
        <span className="text-danger-fg">{tiered.filter((r) => r.tier === 'blank').length} no address</span>
        <span className="text-muted-foreground">{pctMailable}% can be mailed without confirming</span>
        <span className="text-danger-fg">{tiered.filter((r) => r.bounced).length} letter returned</span>
      </div>

      {/* Toolbar: search + address-status pills + export/template */}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          aria-label="Search guards"
          value={q}
          onChange={(e) => { setQ(e.target.value); setPage(1) }}
          placeholder="Search name or guard code…"
          className={cn('w-full sm:w-64', TAP_MD)}
        />
        <div role="group" aria-label="Filter by address" className={PILL_GROUP}>
          {FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              aria-pressed={tier === f.key}
              onClick={() => { setTier(f.key); setPage(1) }}
              className={cn(TAP_MD, pillClass(tier === f.key))}
            >
              {f.label}
              <span className="ml-1.5 tabular-nums opacity-70">{counts[f.key]}</span>
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Button asChild variant="outline" className={TAP_MD}>
            <a href={exportHref} className={TAP_MD}>
              <Download aria-hidden="true" /> Export CSV
            </a>
          </Button>
          <Button type="button" variant="outline" onClick={downloadTemplate} className={TAP_MD}>
            <FileDown aria-hidden="true" /> Template
          </Button>
        </div>
      </div>

      {/* List: phone cards + table (ResponsiveTable renders both; CSS shows one) */}
      {filtered.length === 0 ? (
        <div className="rounded-lg border bg-card">
          {q.trim() || tier !== 'all' ? (
            <EmptyState kind="no-match" message="No guards match." onClearFilters={() => { setQ(''); setTier('all'); setPage(1) }} />
          ) : (
            <EmptyState kind="nothing-yet" message="No guards with open AWOL cases." />
          )}
        </div>
      ) : (
        <div className="space-y-2">
          <ResponsiveTable columns={columns} rows={pageRows} rowKey={(r) => r.employeeId} cardVariant="list" rowPadClass="py-3" rowClassName={() => MAIN_OWN_ROW} />
          {filtered.length > PAGE_SIZE && (
            <div className="overflow-hidden rounded-lg border">
              <PaginationFooter
                page={currentPage}
                perPage={PAGE_SIZE}
                total={filtered.length}
                prevHref={currentPage > 1 ? `p${currentPage - 1}` : null}
                nextHref={currentPage < totalPages ? `p${currentPage + 1}` : null}
                perPageOptions={[PAGE_SIZE]}
                onPerPageChange={() => {}}
                onPageSelect={setPage}
                onNavigate={(href) => setPage(Number(href.slice(1)))}
              />
            </div>
          )}
        </div>
      )}

      {/* Shared edit dialog — re-seeds on open; refresh in place on save */}
      {editRow && (
        <AddressEditDialog
          open={!!editRow}
          onOpenChange={(v) => { if (!v) closeEdit(editRow)() }}
          employeeId={editRow.employeeId}
          guardName={editRow.name}
          initial={{
            street: editRow.street ?? '',
            barangay: editRow.barangay ?? '',
            city: editRow.city ?? '',
            postalCode: editRow.postal ?? '',
          } satisfies MailingAddress}
          bounce={editRow.bounceInfo}
          onSaved={() => { closeEdit(editRow)(); void safeRefresh() }}
        />
      )}
    </section>
  )
}
