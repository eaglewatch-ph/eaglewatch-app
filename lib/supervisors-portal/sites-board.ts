import 'server-only'
import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { getSitesBoard, type SitesBoard } from '@/lib/dashboard/role-home/fetchers/sites-board'

// Keyed by one string because cache() compares arguments by identity.
const readBoard = cache(async (idsKey: string): Promise<SitesBoard> => {
  const supabase = await createClient()
  const access = await requireSupervisorOrAdmin()
  const ids = new Set(idsKey.split(','))
  return getSitesBoard(supabase, access.detachments.filter((d) => ids.has(d.id)).map((d) => ({ id: d.id, name: d.name })))
})

/** The Dashboard's site board, read once per render: the My Sites card and the "sites short of guards" row share it. */
export function getSupervisorSitesBoard(detachmentIds: string[]): Promise<SitesBoard> {
  return readBoard([...detachmentIds].sort().join(','))
}
