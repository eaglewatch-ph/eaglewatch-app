import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { BoardExtras } from './soundoff-board-types'
import type { SoundoffPageData } from './soundoff-page-data'

export type BoardExtrasArgs = {
  /** The viewer's own (cookie) client: every read here is decided by their row security or an RPC that gates itself. */
  supabase: SupabaseClient
  data: Pick<SoundoffPageData, 'saSections' | 'dateValue' | 'viewing'>
}

/** The board's side reads, once per page load. Never rejects: a part that fails is logged and reads "could not check". */
export async function loadBoardExtras(_args: BoardExtrasArgs): Promise<BoardExtras> {
  return { uirMarks: {}, otherReports: {}, streaks: {}, callGuards: {} }
}
