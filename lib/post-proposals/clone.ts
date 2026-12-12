import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { SupervisorPortalAccess } from '@/lib/auth'
import { getOpenProposal, getProposal, LIVE_POST_COLUMNS_WITH_AREA, mapLivePostRow } from './read'
import { applyItemsToPosts } from './apply-preview'
import { cloneItems } from './seed'
import type { LivePost, ProposalItem } from './types'

export type CloneTargetVersion = { proposalId: string | null; expectedUpdatedAt: string | null }
export type CloneSource = { kind: 'detachment' | 'template'; id: string }

export class CloneError extends Error {}

/** Resolve the selected area, including existing-area picker items with no name. */
export async function resolveCloneAreas<T extends LivePost & { fromItem?: ProposalItem | null }>(posts: T[]): Promise<T[]> {
  const ids = [...new Set(posts.flatMap(post => post.area_id ? [post.area_id] : []))]
  const supabase = await createClient()
  const areas = await selectAllInChunks<{ id: string; name: string }>(ids, chunk =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('inspection_quadrants').select('id, name').in('id', chunk),
  )
  const names = new Map(areas.map(area => [area.id, area.name]))
  return posts.map(post => {
    // The generic after-table preview falls back to the old live area label.
    // A copied update must instead respect explicit clearing (both fields
    // null), or its new free-text area name, just as SQL applies the item.
    if (!post.area_id) return post.fromItem ? { ...post, area_name: post.fromItem.area_name } : post
    const name = names.get(post.area_id)
    if (!name) throw new CloneError('A source area is no longer available. Refresh the proposal first.')
    return { ...post, area_name: name }
  })
}

export async function readClonePosts(detachmentId: string): Promise<LivePost[]> {
  const supabase = await createClient()
  const rows = await fetchAllRows<Parameters<typeof mapLivePostRow>[0]>(() =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachment_posts').select(LIVE_POST_COLUMNS_WITH_AREA)
      .eq('detachment_id', detachmentId).order('display_order'),
  )
  return rows.map(mapLivePostRow)
}

async function readSource(source: CloneSource, access: SupervisorPortalAccess) {
  if (source.kind === 'detachment') {
    if (!access.isAdmin && !access.detachmentIds.includes(source.id)) throw new CloneError('Source detachment is not in your assignments.')
    const posts = (await readClonePosts(source.id)).filter(post => post.is_active)
    if (!posts.length) throw new CloneError('No active posts are available in this source.')
    return posts
  }
  const template = await getProposal(source.id)
  if (!template?.template_name || template.status !== 'draft') throw new CloneError('Template not found.')
  if (!access.isAdmin && template.detachment_id && !access.detachmentIds.includes(template.detachment_id)) {
    throw new CloneError('This template is not in your assignments.')
  }
  // Legacy templates may contain update/deactivate items: hydrate only their
  // changed posts, never copy the unrelated live roster or resurrect a post.
  const live = template.detachment_id ? await readClonePosts(template.detachment_id) : []
  return resolveCloneAreas(applyItemsToPosts(live, template.items).filter(post => post.is_active && post.fromItem))
}

export async function prepareClone(targetDet: string, source: CloneSource, version: CloneTargetVersion, access: SupervisorPortalAccess) {
  const [proposal, live, sourceItems] = await Promise.all([
    getOpenProposal(targetDet), readClonePosts(targetDet), readSource(source, access),
  ])
  if ((proposal?.id ?? null) !== version.proposalId || (proposal?.updated_at ?? null) !== version.expectedUpdatedAt) {
    throw new CloneError('This proposal was changed since you loaded it. Reload and try again.')
  }
  if (proposal && proposal.status !== 'draft') throw new CloneError('Withdraw the submitted proposal before adding posts.')
  if (!sourceItems.length) throw new CloneError('There are no posts to copy.')
  const existing = proposal?.items ?? []
  const after = applyItemsToPosts(live, existing).filter(post => post.is_active)
  const added = cloneItems(sourceItems, {
    // Inactive/deactivated codes remain reserved by the database unique index.
    existingCodes: [...live.map(post => post.post_code), ...after.map(post => post.post_code)],
    hasDc: after.some(post => post.command_role === 'dc'), hasAdc: after.some(post => post.command_role === 'adc'),
  }).map((item, index) => ({ ...item, sort_order: existing.length + index }))
  const changes = added.flatMap((item, index) => {
    const original = sourceItems[index]
    const notes = []
    if (item.post_code !== original.post_code) notes.push(`${original.post_code} → ${item.post_code} (code already in use)`)
    if (item.command_role !== original.command_role) notes.push(`${item.post_code}: duplicate command role removed`)
    return notes
  })
  return { items: [...existing, ...added], added, changes }
}
