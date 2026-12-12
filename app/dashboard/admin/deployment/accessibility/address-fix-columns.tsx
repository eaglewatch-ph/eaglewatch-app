// Column definitions for the address-fix list, as ResponsiveTable columns: the table shows every column, the phone card takes name / code / chip / fact /
// main action / menu from the tagged ones and puts the rest in Details. Street / barangay / city are separate columns because HR edits FIELDS, not the
// joined display string. Imported only by AddressFixTabClient.
import type { ReactNode } from 'react'
import type { RTColumn } from '@/components/cards/responsive-table'
import type { MobileSortOption } from '@/components/tables/MobileSortSelect'
import { PhtDate } from '@/components/datetime/PhtDate'
import { StatusChip, type StatusChipProps } from '@/components/ui/status-chip'
import { ADDRESS_FIX_META, type AddressFixCategory } from '@/lib/accessibility/address-fix'
import type { TravelRow } from '@/lib/accessibility/travel-loader'
import { GuardName, muted, sortHead, type SortOpts } from './accessibility-columns'

/** The tone of each category's chip: the fix cost, cheapest (info) to costliest (danger); dismissed is out of the way (neutral). */
const CATEGORY_CHIP: Record<AddressFixCategory, Pick<StatusChipProps, 'tone' | 'icon'>> = {
  never_geocoded: { tone: 'info' },
  no_city: { tone: 'danger' },
  province_as_city: { tone: 'warning' },
  unresolvable: { tone: 'warning', icon: 'attention' },
  dismissed: { tone: 'neutral' },
}

export function CategoryChip({ category }: { category: AddressFixCategory }) {
  return <span title={ADDRESS_FIX_META[category].fix}><StatusChip {...CATEGORY_CHIP[category]}>{ADDRESS_FIX_META[category].label}</StatusChip></span>
}

/** The phone's Sort list: the same columns the table headers sort (page.tsx ADDRESS_SORT_FIELD). */
export const ADDRESS_SORT_OPTIONS: MobileSortOption[] = [
  { key: 'guardName', label: 'Guard', kind: 'text' }, { key: 'detachmentName', label: 'Detachment', kind: 'text' },
  { key: 'city', label: 'City', kind: 'text' }, { key: 'km', label: 'Straight distance', kind: 'number' },
]

export type AddressFixColumnOpts = SortOpts & {
  /** The viewer may open HR profiles: the guard's name is a link only then. */
  canViewEmployees: boolean
  /** The main action + "Action ···" menu of a row (editors only; the page builds them, it owns every call and dialog). */
  actions?: { main: (r: TravelRow) => ReactNode; menu: (r: TravelRow) => ReactNode }
}

export function addressFixColumnsFor(o: AddressFixColumnOpts): RTColumn<TravelRow>[] {
  return [
    {
      id: 'guard', card: 'name', ...sortHead('Guard', 'guardName', o),
      render: (r) => <GuardName name={r.guardName ?? '—'} employeeId={r.id} canView={o.canViewEmployees} className="font-medium" />,
      cardRender: (r) => <GuardName name={r.guardName ?? '—'} employeeId={r.id} canView={o.canViewEmployees} />,
    },
    { id: 'guard_code', label: 'Guard code', card: 'code', render: (r) => <span className="font-mono text-xs">{r.guardCode ?? '—'}</span> },
    {
      id: 'detachment', card: 'fact', ...sortHead('Detachment', 'detachmentName', o),
      render: (r) => <span className="break-words">{r.detachmentName ?? '—'}</span>,
      cardRender: (r) => [r.detachmentName ?? 'No detachment', r.city].filter(Boolean).join(' · '),
    },
    { id: 'street', label: 'Street', render: (r) => <span className={`${muted} break-words`}>{r.street ?? '—'}</span> },
    { id: 'barangay', label: 'Barangay', render: (r) => <span className={muted}>{r.barangay ?? '—'}</span> },
    { id: 'city', ...sortHead('City', 'city', o), cardLabel: '', render: (r) => <span className={muted}>{r.city ?? '—'}</span> }, // on the phone it sits in the fact line
    {
      id: 'category', label: 'Fix needed', card: 'chip',
      render: (r) => (r.addressFixCategory ? <CategoryChip category={r.addressFixCategory} /> : <span className={muted}>—</span>),
    },
    {
      id: 'fix', label: 'What to do',
      render: (r) => (r.addressFixCategory ? (
        <div className="max-w-[260px] space-y-0.5 text-xs text-muted-foreground">
          <p>{ADDRESS_FIX_META[r.addressFixCategory].fix}</p>
          {r.addressFixCategory === 'dismissed' && r.addressFixNote && <p className="italic">“{r.addressFixNote}”</p>}
        </div>
      ) : <span className={muted}>—</span>),
      cardRender: (r) => (r.addressFixCategory
        ? <>{ADDRESS_FIX_META[r.addressFixCategory].fix}{r.addressFixCategory === 'dismissed' && r.addressFixNote ? <> <em>“{r.addressFixNote}”</em></> : null}</>
        : null),
    },
    {
      id: 'km', ...sortHead('Straight distance', 'km', o),
      render: (r) => (r.km !== null ? <span className="tabular-nums">{r.km} km</span> : <span className={muted}>—</span>),
    },
    { id: 'claimed', label: "Guard's travel time", render: (r) => <span className={muted}>{r.claimRaw ?? '—'}</span> },
    {
      id: 'geocoded', label: 'Located on',
      render: (r) => (r.geocodedAt ? <span className={muted}><PhtDate instant={r.geocodedAt} /></span> : <span className={muted}>Never</span>),
    },
    ...(o.actions ? [{
      id: 'actions', label: 'Actions', card: 'mainAction' as const, pinEnd: '16.5rem', align: 'right' as const, thClassName: 'px-2', tdClassName: 'px-2',
      render: (r: TravelRow) => <div className="flex items-center justify-end gap-2">{o.actions!.main(r)}{o.actions!.menu(r)}</div>,
      cardRender: (r: TravelRow) => o.actions!.main(r),
    }, { id: 'menu', label: 'Action menu', card: 'menu' as const, tableHidden: true, render: (r: TravelRow) => o.actions!.menu(r) }] : []),
  ]
}
