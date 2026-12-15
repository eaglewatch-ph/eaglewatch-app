import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { ColumnDef, MobileFieldsConfig, StatusTaxonomyEntry } from '@/components/admin/queue-page/types'
import StatusDropdown from './StatusDropdown'
import DetachmentRowActions from './DetachmentRowActions'
import type { DetachmentStatus } from '@/types/master-lists'
import DriftBadge from './DriftBadge'
import type { DriftCell } from '@/lib/detachments/drift'
import CompletenessBadge from './CompletenessBadge'
import { PhoneNumber } from '@/components/PhoneNumber'
import RelationBadge, { type DetachmentRelation } from './RelationBadge'

/** Flat, serializable row shape passed Server → Client (plain data only). */
export type DetachmentRow = {
  id: string
  detachment_id: string | null
  name: string
  area: string | null
  city: string | null
  status: DetachmentStatus
  client_id: string | null
  client_name: string | null
  client_number: number | null
  client_group_name: string | null
  contact_number: string | null
  email: string | null
  address_1: string | null
  address_2: string | null
  uniform_type: string | null
  duty_ds_start: string | null
  start_date: string | null
  end_date: string | null
  dc_name: string | null
  dc_contact: string | null
  roster_cluster_ids: string[]
  drift: DriftCell
  completeness: number
  /** Main / sub grouping for the Name pill — null for a detachment that is neither. */
  relation: DetachmentRelation
}

/** 3 sections. operational + single_post expanded; terminated default-collapsed.
 *  tone maps to an existing StatusTone (no new tone names). */
export const DETACHMENT_TAXONOMY: StatusTaxonomyEntry[] = [
  { id: 'operational', label: 'Operational',  tone: 'acknowledged' },
  { id: 'single_post', label: 'Single Post',  tone: 'info' },
  { id: 'terminated',  label: 'Terminated',   tone: 'cancelled', defaultCollapsed: true },
]

type BuildOpts = {
  canEdit: boolean; canRoster: boolean; canFileMovement?: boolean; canMerge?: boolean
  /** false while no Client Group exists: the Group column would be all dashes. Defaults to true. */
  showClientGroup?: boolean
}

export function buildDetachmentColumns({ canEdit, canRoster, canFileMovement, canMerge, showClientGroup = true }: BuildOpts): ColumnDef<DetachmentRow>[] {
  return [
    {
      id: 'detachment_id',
      label: 'ID',
      className: 'font-mono text-xs text-gray-700',
      width: '64px',
      sortable: { key: 'id' },
      render: (r) => r.detachment_id ?? '—',
    },
    {
      // Flexible column — intentionally NO `width`, so it absorbs the table's
      // remaining space under the shared fixed layout.
      id: 'name',
      label: 'Name',
      className: 'font-medium',
      sortable: { key: 'name' },
      render: (r) => (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <Link href={`/dashboard/admin/clients/detachments/${r.id}`} className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:underline')}>
            {r.name}
          </Link>
          <RelationBadge relation={r.relation} />
        </div>
      ),
    },
    { id: 'area', label: 'Area', className: 'text-gray-600', width: '92px', sortable: { key: 'area' }, render: (r) => r.area ?? '—' },
    { id: 'city', label: 'City', className: 'text-gray-600', width: '112px', sortable: { key: 'city' }, render: (r) => r.city ?? '—' },
    { id: 'company', label: 'Company', className: 'text-gray-600', width: '132px', sortable: { key: 'company' }, render: (r) => r.client_name ?? '—' },
    { id: 'client_number', label: 'Client ID', className: 'text-gray-600 tabular-nums', width: '84px', sortable: { key: 'client_number', kind: 'number' }, render: (r) => r.client_number ?? '—' },
    ...(showClientGroup ? [{ id: 'client_group', label: 'Group', className: 'text-gray-600', width: '132px', sortable: { key: 'client_group' }, render: (r: DetachmentRow) => r.client_group_name ?? '—' }] : []),
    // Site phone, tap-to-call. Hideable via Columns; the "No site phone" chip
    // lists the blanks.
    { id: 'phone', label: 'Phone', className: 'text-xs', width: '124px', render: (r) => <PhoneNumber value={r.contact_number} compact /> },
    {
      id: 'drift',
      label: 'Drift',
      width: '84px',
      sortable: { key: 'drift', kind: 'number' },
      render: (r) => <DriftBadge cell={r.drift} />,
    },
    {
      id: 'completeness',
      label: 'Data',
      width: '96px',
      sortable: { key: 'completeness', kind: 'number' },
      render: (r) => <CompletenessBadge score={r.completeness} />,
    },
    {
      id: 'status',
      label: 'Status',
      className: 'w-32',
      width: '128px',
      render: (r) => <StatusDropdown id={r.id} name={r.name} value={r.status} startDate={r.start_date} endDate={r.end_date} disabled={!canEdit} />,
    },
    {
      id: 'actions',
      label: 'Action',
      width: '184px',
      thClassName: 'text-right',
      className: 'text-right',
      render: (r) => (
        <DetachmentRowActions
          canEdit={canEdit}
          canRoster={canRoster}
          canFileMovement={canFileMovement}
          canMerge={canMerge}
          detachment={{
            id: r.id, detachment_id: r.detachment_id, name: r.name, status: r.status,
            contact_number: r.contact_number, email: r.email,
            address_1: r.address_1, address_2: r.address_2, city: r.city ?? '', area: r.area,
            uniform_type: r.uniform_type, duty_ds_start: r.duty_ds_start, start_date: r.start_date,
            end_date: r.end_date,
          }}
          clientName={r.client_name}
          dcName={r.dc_name}
          dcContact={r.dc_contact}
          rosterClusterIds={r.roster_cluster_ids.length > 0 ? r.roster_cluster_ids : [r.id]}
        />
      ),
    },
  ]
}

export function buildDetachmentMobileFields({ canEdit, canRoster, canFileMovement, canMerge }: BuildOpts): MobileFieldsConfig<DetachmentRow> {
  return {
    primary: (r) => (
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <Link href={`/dashboard/admin/clients/detachments/${r.id}`} className={cn(TAP_MD, 'inline-flex items-center font-medium text-blue-600')}>
          {r.name}
        </Link>
        <RelationBadge relation={r.relation} />
      </div>
    ),
    secondary: (r) => (
      <span className="text-xs text-gray-500">
        {(r.detachment_id ?? '—')} · {r.client_name ?? '—'}{r.client_number != null ? ` (${r.client_number})` : ''}
      </span>
    ),
    body: (r) => (
      <div className="flex items-center justify-between gap-2 text-xs text-gray-600">
        <span>
          {(r.area ?? '—')} · {(r.city ?? '—')}
          {r.contact_number && <> · <PhoneNumber value={r.contact_number} compact /></>}
        </span>
        <div className="flex items-center gap-2">
          <DriftBadge cell={r.drift} />
          <CompletenessBadge score={r.completeness} />
        </div>
      </div>
    ),
    footer: (r) => (
      <div className="flex items-center justify-between gap-2">
        <StatusDropdown id={r.id} name={r.name} value={r.status} startDate={r.start_date} endDate={r.end_date} disabled={!canEdit} />
        <DetachmentRowActions
          canEdit={canEdit}
          canRoster={canRoster}
          canFileMovement={canFileMovement}
          canMerge={canMerge}
          detachment={{
            id: r.id, detachment_id: r.detachment_id, name: r.name, status: r.status,
            contact_number: r.contact_number, email: r.email,
            address_1: r.address_1, address_2: r.address_2, city: r.city ?? '', area: r.area,
            uniform_type: r.uniform_type, duty_ds_start: r.duty_ds_start, start_date: r.start_date,
            end_date: r.end_date,
          }}
          clientName={r.client_name}
          dcName={r.dc_name}
          dcContact={r.dc_contact}
          rosterClusterIds={r.roster_cluster_ids.length > 0 ? r.roster_cluster_ids : [r.id]}
        />
      </div>
    ),
  }
}
