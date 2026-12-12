// app/dashboard/admin/clients/detachments/[id]/idofs/load-paperwork-prefill.ts — server-only.
//
// Reads the entry named by new/page.tsx's `?fromIdof=` and returns its paperwork
// prefill. The id is untrusted URL input: it must be uuid-shaped AND the row must
// belong to THIS detachment (scoped in the query, not checked after) — a missing
// row, a row on another detachment, or a failed read all mean "no prefill"
// (a plain blank form), never an error page.
import 'server-only'
import type { createClient } from '@/lib/supabase/server'
import type { IdofEntry } from '@/types/master-lists'
import { buildPaperworkPrefill, PAPERWORK_PREFILL_COLUMNS, type PaperworkPrefill } from './build-paperwork-prefill'
import { UUID_RE } from '@/lib/uuid'

type Db = Awaited<ReturnType<typeof createClient>>

export async function loadPaperworkPrefill(
  supabase: Db,
  detachmentId: string,
  fromIdof: string | undefined | null,
): Promise<PaperworkPrefill | null> {
  if (!fromIdof || !UUID_RE.test(fromIdof)) return null
  const { data, error } = await supabase
    .from('idof_entries')
    .select(PAPERWORK_PREFILL_COLUMNS)
    .eq('id', fromIdof)
    .eq('detachment_id', detachmentId)
    .maybeSingle()
  if (error) {
    console.error('[idof-new] fromIdof load failed', { detachmentId, fromIdof, code: error.code, message: error.message })
    return null
  }
  if (!data) return null
  return buildPaperworkPrefill(data as unknown as Partial<IdofEntry>)
}
