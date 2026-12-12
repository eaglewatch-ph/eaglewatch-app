'use server'
// On-demand CSV export for the DTR ↔ Sound-off divergence report — fetched on
// click (not eagerly serialized into the page payload). Independent endpoint →
// re-checks the manhour section gate, matching the parent layout's guard.

import { createClient } from '@/lib/supabase/server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { loadDayoffDivergences } from '@/lib/soundoff/divergence-load'
import { toCsvRow, type CsvRow } from './csv'

export async function exportDivergenceRows(days: number): Promise<CsvRow[]> {
  await requireAdminSection('manhour')
  const supabase = await createClient()
  const { rows } = await loadDayoffDivergences(supabase, { days })
  return rows.map(toCsvRow)
}
