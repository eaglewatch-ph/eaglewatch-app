// lib/post-inspections/load-settings.ts
//
// Server loaders for the Post Inspections settings surfaces. Server-only —
// do not import from 'use client' modules (types live in ./types).

import { createClient } from '@/lib/supabase/server'
import type {
  InspectionAssignment, InspectionConfig, InspectionQuadrant,
  InspectionQuadrantPost, InspectionRoundWindow, InspectionSettingsBundle, PoolPost,
} from './types'

export type ConfigIndexRow = {
  config: InspectionConfig
  detachment: { id: string; name: string; status: string | null }
  quadrant_count: number
  assignment_count: number
  has_form: boolean
}

/** Index page: every detachment with an inspection_configs row + counts. */
export async function loadInspectionConfigsIndex(): Promise<ConfigIndexRow[]> {
  const supabase = await createClient()
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const [{ data: configs, error }, { data: quadrants }, { data: assignments }, { data: templates }] = await Promise.all([
    (supabase as any).from('inspection_configs')
      .select('*, detachments!detachment_id(id, name, status)')
      .order('created_at', { ascending: true })
      .limit(500),
    (supabase as any).from('inspection_quadrants').select('detachment_id').limit(5000),
    (supabase as any).from('inspection_assignments').select('detachment_id').eq('is_active', true).limit(5000),
    (supabase as any).from('inspection_templates')
      .select('detachment_id, current_version_id').limit(5000),
  ])
  /* eslint-enable @typescript-eslint/no-explicit-any */
  if (error) throw new Error(error.message)

  const qCount = new Map<string, number>()
  for (const q of quadrants ?? []) qCount.set(q.detachment_id, (qCount.get(q.detachment_id) ?? 0) + 1)
  const aCount = new Map<string, number>()
  for (const a of assignments ?? []) aCount.set(a.detachment_id, (aCount.get(a.detachment_id) ?? 0) + 1)
  const formByDet = new Map<string, boolean>()
  for (const t of templates ?? []) formByDet.set(t.detachment_id, t.current_version_id != null)

  return (configs ?? []).map((row: Record<string, unknown>) => {
    const det = row.detachments as { id: string; name: string; status: string | null }
    const { detachments: _drop, ...config } = row
    return {
      config: config as InspectionConfig,
      detachment: det,
      quadrant_count: qCount.get((config as InspectionConfig).detachment_id) ?? 0,
      assignment_count: aCount.get((config as InspectionConfig).detachment_id) ?? 0,
      has_form: formByDet.get((config as InspectionConfig).detachment_id) ?? false,
    }
  }).sort((a: ConfigIndexRow, b: ConfigIndexRow) => a.detachment.name.localeCompare(b.detachment.name))
}

/** Settings page: everything for one detachment. The reads run in parallel EXCEPT that the config (which carries
 *  the round-windows revision, i.e. the editor's concurrency token) is read strictly BEFORE the windows. */
export async function loadInspectionSettings(detachmentId: string): Promise<InspectionSettingsBundle | null> {
  const supabase = await createClient()
  /* eslint-disable @typescript-eslint/no-explicit-any */
  // INVARIANT: the token must never be NEWER than the windows it guards. These are separate requests (separate
  // snapshots), so reading them together could pair windows from revision 7 with a config read at revision 8
  // (another admin saved in between): the editor would then hold stale windows under a current token and its next
  // save would silently overwrite that edit. Reading the config first makes the token at most as new as the
  // windows; a later save then fails the revision check (EWT01, a safe refusal) instead of overwriting.
  const [[det, quadrants, assignments, posts], [config, windows]] = await Promise.all([
    Promise.all([
      (supabase as any).from('detachments').select('id, name').eq('id', detachmentId).maybeSingle(),
      (supabase as any).from('inspection_quadrants').select('*')
        .eq('detachment_id', detachmentId).order('sort_order').order('created_at'),
      (supabase as any).from('inspection_assignments').select('*')
        .eq('detachment_id', detachmentId).order('shift').order('created_at'),
      (supabase as any).from('detachment_posts')
        .select('id, post_code, post_name, shift_filter, command_role, post_type, is_active, display_order')
        .eq('detachment_id', detachmentId).order('display_order'),
    ]),
    (async () => {
      const cfg = await (supabase as any).from('inspection_configs').select('*').eq('detachment_id', detachmentId).maybeSingle()
      const win = await (supabase as any).from('inspection_round_windows').select('*')
        .eq('detachment_id', detachmentId).order('shift').order('round_no')
      return [cfg, win] as const
    })(),
  ])
  /* eslint-enable @typescript-eslint/no-explicit-any */
  if (!det.data) return null

  const quadrantIds = new Set((quadrants.data ?? []).map((q: InspectionQuadrant) => q.id))
  let quadrantPosts: InspectionQuadrantPost[] = []
  if (quadrantIds.size > 0) {
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { data } = await (supabase as any).from('inspection_quadrant_posts')
      .select('quadrant_id, post_id').in('quadrant_id', [...quadrantIds])
    quadrantPosts = (data ?? []) as InspectionQuadrantPost[]
  }

  return {
    detachment: det.data as { id: string; name: string },
    config: (config.data ?? null) as InspectionConfig | null,
    quadrants: (quadrants.data ?? []) as InspectionQuadrant[],
    quadrantPosts,
    assignments: (assignments.data ?? []) as InspectionAssignment[],
    roundWindows: (windows.data ?? []) as InspectionRoundWindow[],
    posts: (posts.data ?? []) as PoolPost[],
  }
}
