'use server'
// app/dashboard/admin/clients/idof/(hub)/post-proposals/actions.ts
//
// getReviewContext — the ONE 'use server' export mounted by
// ProposalExpandedPanel.tsx, to lazily load a single proposal's full review
// context (the proposal itself, live posts, IDOF ledger, area list, IDOF
// option labels) only when an admin expands its row on the cross-site queue,
// rather than preloading it for every row in the list.
//
// Every export from a 'use server' module is its own directly-callable POST
// endpoint (CLAUDE.md's authz hard rule) — this one is READ-ONLY, so it is
// gated on the VIEW axis: getAdminAccess() + canViewSection(access,
// 'clients'), the same pattern as
// app/dashboard/admin/clients/detachments/command-drawer-data.ts and
// app/dashboard/admin/clients/detachments/[id]/posts/export/route.ts.
// requireSectionEdit() alone is NOT used here — it passes every non-admin —
// and this action never writes, so the edit axis doesn't apply either.

import { getAdminAccess, canViewSection, canEditSection } from '@/lib/admin-rbac/access'
import { getProposal, loadEditorContext } from '@/lib/post-proposals/read'
import { formatDatePHT, todayPHT } from '@/lib/datetime/pht'
import type { Proposal, LivePost } from '@/lib/post-proposals/types'
import type { DetachmentArea } from '@/lib/detachment-areas/types'
import type { IdofEntry } from '@/types/master-lists'

export type ReviewContext = {
  proposal: Proposal
  live: LivePost[]
  idofs: IdofEntry[]
  areas: DetachmentArea[]
  idofOptions: { id: string; label: string }[]
  todayStr: string
  canEdit: boolean
  darOn: boolean
}

type Result = { ok: true; data: ReviewContext } | { ok: false; error: string }

/** Mirrors PendingChangesPanel.tsx's private idofOptionLabel — kept as its
 *  own small copy here rather than exported from that file, since that file
 *  belongs to Task 8's admin posts page and isn't part of this task's scope. */
function idofOptionLabel(e: IdofEntry): string {
  const range = `${formatDatePHT(e.start_date)} – ${e.end_date ? formatDatePHT(e.end_date) : 'ongoing'}`
  return e.idof_number ? `${e.idof_number} · ${range}` : range
}

// authz-ok: canViewSection('clients') gates it, and its only data paths, getProposal (lib/post-proposals/read.ts) and loadEditorContext
//   (read.ts), read through the session client (createClient), so RLS applies. The module's service-role functions are the notification
//   emitters emitProposalFiled / emitProposalReviewed (read.ts), which this action never calls.
export async function getReviewContext(proposalId: string): Promise<Result> {
  const access = await getAdminAccess()
  if (!canViewSection(access, 'clients')) {
    return { ok: false, error: 'You do not have access to view this proposal.' }
  }

  const proposal = await getProposal(proposalId)
  if (!proposal) return { ok: false, error: 'Proposal not found.' }
  if (!proposal.detachment_id) {
    return { ok: false, error: 'This is a template proposal, not a detachment proposal.' }
  }

  try {
    const ctx = await loadEditorContext(proposal.detachment_id)
    return {
      ok: true,
      data: {
        proposal,
        live: ctx.live,
        idofs: ctx.idofs,
        areas: ctx.areas,
        idofOptions: ctx.idofs.map((e) => ({ id: e.id, label: idofOptionLabel(e) })),
        todayStr: todayPHT(),
        canEdit: canEditSection(access, 'clients'),
        darOn: ctx.darOn,
      },
    }
  } catch (err) {
    console.error('[getReviewContext] could not load editor context', err)
    return { ok: false, error: "Could not load this proposal's review context. Please try again." }
  }
}
