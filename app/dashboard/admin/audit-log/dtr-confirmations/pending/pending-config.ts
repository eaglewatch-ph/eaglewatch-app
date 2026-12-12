// app/dashboard/admin/audit-log/dtr-confirmations/pending/pending-config.ts
//
// Shared plain-data config for the DTR pending drill page — imported by the
// server page, the client wrapper, and the columns module.
import type { StatusTaxonomyEntry } from '@/components/admin/queue-page/types'

/** Valid ?sort= keys — must stay in step with sortPendingSites' switch. */
export const SORT_KEYS = ['site', 'client', 'area', 'accountable', 'cells', 'oldest'] as const

/** Flattened row for the shell — plain data only (no functions). */
export type PendingDrillRow = {
  id: string
  name: string
  clientName: string | null
  area: string | null
  accountable: string | null
  accountablePosition: string | null
  pendingCells: number
  /** YYYY-MM-DD */
  oldestWorkDate: string
  daysPending: number
  status: 'assigned' | 'unassigned'
}

export const PENDING_TAXONOMY: StatusTaxonomyEntry[] = [
  {
    id: 'unassigned',
    label: 'No accountable party',
    tone: 'flagged',
    definition:
      'No on-site command and no Security Assistant assigned in detachment_supervisors — nobody to chase for these confirmations. Assigning someone is an admin data chore.',
    emptyTitle: 'No unassigned sites',
    emptyBody: 'Every pending site has an accountable party.',
  },
  {
    id: 'assigned',
    label: 'Has accountable party',
    tone: 'pending',
    definition:
      'Accountable party = highest-ranking on-site command, else the assigned roving Security Assistant.',
    emptyTitle: "You're all caught up",
    emptyBody: 'Every detachment is caught up on DTR confirmations.',
  },
]
