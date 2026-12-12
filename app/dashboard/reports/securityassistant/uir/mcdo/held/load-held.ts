// The held-list data, shared by the SA page and the admin Held tab (so the two cannot drift). Session client: the row policy scopes
// every read to what the viewer may see (an admin sees all through the policy; an SA only their own stores). Nothing here takes
// an access object, and nothing switches to the admin client except the form's choice texts (form content, not UIR data).
import 'server-only'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { HOLD_REASONS, MCDO_COLOURS, type FormDefinition, type HoldReason } from '@/lib/mcdo-form/types'
import { findLiveChoice, resolveQuestions, typeQuestion } from '@/lib/mcdo-form/definition'
import { parsePageParam } from '@/lib/mcdo-form/routes'
import { loadRovingOptions } from '@/lib/mcdo-form/roving-pick'
import type { HeldRow, TypeChoiceGroup } from './HeldClient'

export const HELD_PAGE_SIZE = 50

type SendRow = { uir_id: string; hold_reasons: HoldReason[] | null; ai_suggested_type: string | null; filed_at: string }
type UirRow = {
  id: string
  uir_ref: string | null
  incident_date: string
  incident_type: string | null
  risk_category: string | null
  detachment_id: string | null
  store_id: string | null
  mcdo_store_id: string | null
  stores: { name: string } | null
  detachments: { name: string } | null
}

export type HeldPageData = {
  rows: HeldRow[]
  groups: TypeChoiceGroup[]
  /** The reason filter in effect (null = all). */
  reason: HoldReason | null
  page: number
  pageSize: number
  /** Held rows matching the filter. */
  total: number
  /** Every held row the viewer can see, whatever the filter. */
  allCount: number
  counts: Partial<Record<HoldReason, number>>
}

export async function loadHeld(sp: Record<string, string | string[] | undefined>): Promise<HeldPageData> {
  const rawReason = typeof sp.reason === 'string' ? sp.reason : ''
  const reason = (HOLD_REASONS as readonly string[]).includes(rawReason) ? (rawReason as HoldReason) : null
  const requested = parsePageParam(sp.page)

  const supabase = await createClient()
  const heldQuery = () => (supabase as any).from('uir_mcdo_sends').select('uir_id, hold_reasons, ai_suggested_type, filed_at', { count: 'exact' }).eq('state', 'held')

  // Facet counts come from every held row's reasons (past the 1000-row cap), not from the visible page.
  const allHeld = await fetchAllRows<{ uir_id: string; hold_reasons: HoldReason[] | null }>(
    () => (supabase as any).from('uir_mcdo_sends').select('uir_id, hold_reasons').eq('state', 'held'),
    1000,
    { tiebreak: 'uir_id' },
  )
  const counts: Partial<Record<HoldReason, number>> = {}
  for (const r of allHeld) for (const h of r.hold_reasons ?? []) counts[h] = (counts[h] ?? 0) + 1

  const readPage = (p: number) => {
    const q = heldQuery()
    const offset = (p - 1) * HELD_PAGE_SIZE
    return (reason ? q.contains('hold_reasons', [reason]) : q)
      .order('filed_at', { ascending: false }).order('uir_id', { ascending: true }).range(offset, offset + HELD_PAGE_SIZE - 1)
  }
  let fetched = requested
  let res = await readPage(requested)
  // PostgREST answers an offset beyond the exact count with 416 / PGRST103 (no rows, no count), not an empty page (a Back after
  // the rows were released, a bookmarked page). Page 1 is always satisfiable: read it for the exact total, then serve the last page.
  if (res.error?.code === 'PGRST103') {
    fetched = 1
    res = await readPage(1)
  }
  if (res.error) throw new Error('Held list unavailable')
  const count: number | null = res.count
  const page = Math.min(requested, Math.max(1, Math.ceil((count ?? 0) / HELD_PAGE_SIZE)))
  if (page !== fetched) {
    res = await readPage(page)
    if (res.error) throw new Error('Held list unavailable')
  }
  const sends = (res.data ?? []) as SendRow[]

  const uirs = await selectAllInChunks<UirRow>(
    sends.map((s) => s.uir_id),
    (chunk) => (supabase as any)
      .from('guard_uirs')
      .select('id, uir_ref, incident_date, incident_type, risk_category, detachment_id, store_id, mcdo_store_id, stores(name), detachments!detachment_id(name)')
      .in('id', chunk),
  )
  const uirById = new Map(uirs.map((u) => [u.id, u]))

  // The live TYPE choices of the real form (admin client: the definition table is admin-read only; the choice texts are
  // form content, not UIR data).
  const { data: target } = await (createAdminClient() as any).from('mcdo_form_targets').select('definition').eq('target', 'mcdo').maybeSingle()
  const resolved = target?.definition ? resolveQuestions(target.definition as FormDefinition) : null
  const groups: TypeChoiceGroup[] = resolved && resolved.ok
    ? MCDO_COLOURS.map((colour) => ({ colour, choices: typeQuestion(resolved.q, colour).choices }))
    : []
  const liveSuggestion = (type: string | null): string | null => {
    if (!type) return null
    for (const g of groups) {
      const hit = findLiveChoice({ choices: g.choices } as never, type)
      if (hit) return hit
    }
    return null
  }

  // "Store not picked" rows on a roving post carry the post's stores for the in-row picker (a failed read just hides the picker).
  const roving = await loadRovingOptions(supabase,
    sends.filter((s) => (s.hold_reasons ?? []).includes('no_roving_pick')).map((s) => uirById.get(s.uir_id)).filter((u): u is UirRow => !!u)
      .map((u) => ({ id: u.id, detachment_id: u.detachment_id, store_id: u.store_id, mcdo_store_id: u.mcdo_store_id })),
  ).catch((error) => { console.error('[mcdo-held] roving options read failed', { error }); return new Map() as Awaited<ReturnType<typeof loadRovingOptions>> })

  const rows: HeldRow[] = sends.map((s) => {
    const u = uirById.get(s.uir_id)
    const r = roving.get(s.uir_id)
    return {
      uirId: s.uir_id,
      uirRef: u?.uir_ref ?? null,
      storeName: u?.stores?.name ?? null,
      detachmentName: u?.detachments?.name ?? null,
      incidentDate: u?.incident_date ?? null,
      ourColour: u?.risk_category ?? null,
      ourType: u?.incident_type ?? null,
      holdReasons: s.hold_reasons ?? [],
      suggestedType: liveSuggestion(s.ai_suggested_type),
      ...(r ? { roving: { options: r.options, picked: r.picked, stored: r.stored } } : {}),
    }
  })

  return { rows, groups, reason, page, pageSize: HELD_PAGE_SIZE, total: count ?? 0, allCount: allHeld.length, counts }
}
