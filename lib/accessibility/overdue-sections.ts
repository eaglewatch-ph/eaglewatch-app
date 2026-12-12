// lib/accessibility/overdue-sections.ts
//
// Server-side pagination for the Overdue tab's By guard view (pure: unit-tested without React).

import type { SectionPayload } from '@/components/admin/queue-page/types'
import { OVERDUE_TAXONOMY, parseOverduePerPage } from '@/lib/accessibility/config'
import type { OverdueRow } from '@/lib/accessibility/loader'

function clampPage(raw: string | undefined): number {
  const n = parseInt(raw ?? '1', 10)
  return Number.isFinite(n) && n > 0 ? n : 1
}

// Server-side pagination for the Overdue tab, mirroring the Submissions
// pattern below: per-section URL params, real prev/next hrefs, over-range
// pages clamped to the last real page. The overdue COMPUTATION still needs
// the full grouped set (overdue-ness is judged per guard group) — paging
// bounds what crosses the RSC boundary and hits the DOM.
export function buildOverdueSections(
  rows: OverdueRow[],
  sp: { never_page?: string; overdue_page?: string; noacct_page?: string; unlinked_page?: string; sort?: string; per_page?: string; q?: string },
  detachmentKey: string | null,
): SectionPayload<OverdueRow>[] {
  const perPage = parseOverduePerPage(sp.per_page)
  type OverdueSectionId = 'never' | 'overdue' | 'no_account' | 'unlinked'
  const pageKeys = { never: 'never_page', overdue: 'overdue_page', no_account: 'noacct_page', unlinked: 'unlinked_page' } as const
  const pages = {
    never: clampPage(sp.never_page), overdue: clampPage(sp.overdue_page),
    no_account: clampPage(sp.noacct_page), unlinked: clampPage(sp.unlinked_page),
  }

  const hrefFor = (statusId: OverdueSectionId, page: number): string => {
    const params = new URLSearchParams()
    params.set('tab', 'overdue')
    // Carry the active detachment filter (these hrefs are rebuilt from scratch). The view is the default, so it needs no param.
    if (detachmentKey) params.set('detachment', detachmentKey)
    // Carry the active sort — these hrefs are rebuilt from scratch, so without
    // this a Next click silently reverted the table to the default order.
    if (sp.sort) params.set('sort', sp.sort)
    // Same for the applied guard search: without it Next showed page 2 of the unsearched list.
    if (sp.q) params.set('q', sp.q)
    // Same for the page size: an explicit choice survives Prev / Next.
    if (sp.per_page) params.set('per_page', String(perPage))
    for (const [id, key] of Object.entries(pageKeys) as Array<[OverdueSectionId, string]>) {
      const p = id === statusId ? page : pages[id]
      if (p > 1) params.set(key, String(p))
    }
    return `?${params.toString()}`
  }

  return OVERDUE_TAXONOMY.map((taxonomy) => {
    const id = taxonomy.id as OverdueSectionId
    const all = rows.filter((r) => r.status === id)
    const maxPage = Math.max(1, Math.ceil(all.length / perPage))
    const page = Math.min(pages[id], maxPage)
    return {
      taxonomy,
      rows: all.slice((page - 1) * perPage, page * perPage),
      totalRows: all.length,
      page,
      perPage,
      prevHref: page > 1 ? hrefFor(id, page - 1) : null,
      nextHref: page < maxPage ? hrefFor(id, page + 1) : null,
    }
  })
}
