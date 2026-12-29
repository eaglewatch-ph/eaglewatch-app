// app/dashboard/admin/clients/detachments/[id]/posts/PendingChangesPanel.tsx
//
// Server Component. Loads the detachment's single open post proposal
// (draft or submitted — the DB enforces at most one) and renders the right
// thing for its state:
//   - null              -> nothing (no open proposal)
//   - status 'draft'    -> a one-line "in progress" notice, no actions
//   - status 'submitted' -> the full ReviewPanel (Client Component)
//
// live/idofs/areas/todayStr are threaded down from page.tsx's existing
// loadEditorContext() call rather than re-queried here — this file only
// adds the one extra read (getOpenProposal) plus, for the 'submitted' case,
// the IDOF option list and the filer's display name for the 'draft' case.
import { createClient } from '@/lib/supabase/server'
import { getOpenProposal } from '@/lib/post-proposals/read'
import type { DetachmentArea } from '@/lib/detachment-areas/types'
import type { LivePost } from '@/lib/post-proposals/types'
import type { IdofEntry } from '@/types/master-lists'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { canEditSection } from '@/lib/admin-rbac/access'
import { formatDatePHT } from '@/lib/datetime/pht'
import { PhtDate } from '@/components/datetime/PhtDate'
import { employeeFullNameForUser } from '@/lib/employees/full-name-for-user'
import { ReviewPanel } from '@/components/post-proposals/ReviewPanel'

/** Best-effort display name for the proposal's filer — employees.user_id
 *  (or linked_user_ids) first (supervisors/SAs), profiles fallback (an admin has no employees
 *  row). Never throws; falls back to '(unnamed)'. Mirrors
 *  lib/post-proposals/read.ts:listProposals' resolution for a single id. */
async function resolveFilerName(userId: string): Promise<string> {
  try {
    const supabase = await createClient()
    // Alias-aware: a proposal filed from a linked (second) login names the SA, not the profile fallback.
    const empName = await employeeFullNameForUser(supabase, userId)
    if (empName) return empName
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: prof } = await (supabase as any)
      .from('profiles').select('first_name, last_name, email').eq('id', userId).maybeSingle()
    if (prof) {
      const name = [prof.first_name, prof.last_name].filter(Boolean).join(' ').trim()
      return name || prof.email || '(unnamed)'
    }
    return '(unnamed)'
  } catch {
    return '(unnamed)'
  }
}

function idofOptionLabel(e: IdofEntry): string {
  const range = `${formatDatePHT(e.start_date)} – ${e.end_date ? formatDatePHT(e.end_date) : 'ongoing'}`
  return e.idof_number ? `${e.idof_number} · ${range}` : range
}

export async function PendingChangesPanel({
  detachmentId, live, idofs, areas, todayStr, access, darOn,
}: {
  detachmentId: string
  live: LivePost[]
  idofs: IdofEntry[]
  areas: DetachmentArea[]
  todayStr: string
  access: AdminAccess | null
  darOn: boolean
}) {
  const proposal = await getOpenProposal(detachmentId)
  if (!proposal) return null

  if (proposal.status === 'draft') {
    const filerName = await resolveFilerName(proposal.proposed_by)
    return (
      <div className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm text-zinc-700">
        Draft in progress by <span className="font-medium">{filerName}</span> since{' '}
        <PhtDate instant={proposal.created_at} />.
      </div>
    )
  }

  // proposal.status === 'submitted'
  const idofOptions = idofs.map(e => ({ id: e.id, label: idofOptionLabel(e) }))

  return (
    <ReviewPanel
      key={proposal.id}
      proposal={proposal}
      live={live}
      idofs={idofs}
      areas={areas}
      todayStr={todayStr}
      idofOptions={idofOptions}
      detachmentId={detachmentId}
      canEdit={canEditSection(access, 'clients')}
      darOn={darOn}
    />
  )
}
