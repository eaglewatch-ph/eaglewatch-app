// What every store card, table cell and guard line of the board needs, handed down as one prop.
import type { PageLayout } from '@/lib/ui/page-layout'
import type { Duty } from '@/lib/soundoff/shift-board'
import type { DetachmentStatus } from '../soundoff-page-data'
import type { BoardExtras } from '../soundoff-board-types'
import type { Viewing } from '../shift-coverage'
import type { BoardClient, ShiftKey, UirLines } from './board-logic'

/** One guard's box: from a duty line, or a guard picked to file for (no duty). */
export type BoxRequest = {
  store: DetachmentStatus
  shiftKey: ShiftKey
  guard: { id: string; name: string }
  duty?: Duty
  /** A day-off name was tapped: the day-off row behind it. */
  dayOffId?: string
  side: 'start' | 'end'
  tab?: 'duty' | 'uir'
  /** File End on this open Start. */
  closesStartId?: string
}

export type BoardContext = {
  client: BoardClient
  viewing: Viewing
  /** The viewed date (YYYY-MM-DD). */
  dateValue: string
  layout: PageLayout
  extras: BoardExtras
  uir: UirLines
  /** SA or admin tier: the incident report pages are theirs. */
  canSeeUir: boolean
  /** Who the card lets create a Start or End: the admin tier, or an SA / supervisor at their own site, never on their own record. */
  canFile: (storeId: string, guardId?: string) => boolean
  canEditHours: (storeId: string) => boolean
  /** Admin tier or supervisor: the store name is a link. */
  isAdmin: boolean
  canEditGroups: boolean
  openBox: (request: BoxRequest) => void
  editHours: (store: DetachmentStatus, shift: 'ds' | 'ns') => void
  fileForGuard: (store: DetachmentStatus, shiftKey: ShiftKey) => void
}
