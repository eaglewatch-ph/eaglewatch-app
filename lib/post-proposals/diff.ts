// lib/post-proposals/diff.ts — human-readable review summary of a proposal's items.
import type { LivePost, ProposalItem } from './types'

export type DiffSummary = { creates: number; reactivations?: number; hourChanges: number; deactivations: number; cosmetic: number; areasNew: string[] }

function windowsDiffer(item: ProposalItem, l: LivePost): boolean {
  return item.ds_start !== l.ds_start || item.ds_end !== l.ds_end
    || item.ns_start !== l.ns_start || item.ns_end !== l.ns_end
}

export function summarizeDiff(live: LivePost[], items: ProposalItem[]): DiffSummary {
  const liveById = new Map(live.map(p => [p.id, p]))
  let creates = 0, reactivations = 0, hourChanges = 0, deactivations = 0, cosmetic = 0
  const areasNew = new Set<string>()

  const noteNewArea = (item: ProposalItem) => {
    if (item.area_id == null && item.area_name) areasNew.add(item.area_name)
  }

  for (const item of items) {
    if (item.op === 'create') {
      creates++
      noteNewArea(item)
      continue
    }
    if (item.op === 'reactivate') {
      reactivations++
      noteNewArea(item)
      continue
    }
    if (item.op === 'deactivate') {
      deactivations++
      continue
    }
    // update
    const l = item.post_id ? liveById.get(item.post_id) : undefined
    if (l && windowsDiffer(item, l)) hourChanges++
    else cosmetic++
    noteNewArea(item)
  }

  return { creates, ...(reactivations ? { reactivations } : {}), hourChanges, deactivations, cosmetic, areasNew: [...areasNew] }
}

export function describeDiff(s: DiffSummary): string {
  const parts: string[] = []
  if (s.creates > 0) parts.push(`+${s.creates} post${s.creates === 1 ? '' : 's'}`)
  if (s.reactivations) parts.push(`${s.reactivations} brought back`)
  if (s.hourChanges > 0) parts.push(`${s.hourChanges} hour change${s.hourChanges === 1 ? '' : 's'}`)
  if (s.deactivations > 0) parts.push(`${s.deactivations} deactivated`)
  if (s.cosmetic > 0) parts.push(`${s.cosmetic} renamed`)
  return parts.length ? parts.join(' · ') : 'No changes.'
}
