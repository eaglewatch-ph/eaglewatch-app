import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin, getAuthUser, getMyProfile } from '@/lib/auth'
import IdofEntryForm from '../IdofEntryForm'
import { updateIdof } from '../actions'
import { IdofMismatchWidget } from '@/components/admin/IdofMismatchWidget'
import type { IdofEntry } from '@/types/master-lists'
import { getEmployeeById } from '@/lib/employee-search'
import { loadPreviewData } from '../load-preview-data'
import { loadPaperTrailSuggestions } from '../load-paper-trail-suggestions'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { IDOF_INFORMED_BY_EMBED, informedByName } from '@/lib/idof/informed-by'

export const metadata = { title: 'Edit Authorized Manhour' }


export default async function EditIdofPage({
  params,
}: {
  params: Promise<{ id: string; idofId: string }>
}) {
  await requireAdmin()
  const { id, idofId } = await params
  const supabase = await createClient()

  // See employees/[id]/page.tsx for why .maybeSingle() + error capture:
  // .single() conflates "row missing" with any query error (RLS, network,
  // pool timeout), which silently 404s on transient failures.
  const [
    user,
    { data: detachment, error: detachmentErr },
    { data: entry, error: entryErr },
    previewData,
    paperTrail,
    myProfile,
  ] = await Promise.all([
    getAuthUser(),
    supabase.from('detachments').select('name, status').eq('id', id).maybeSingle(),
    supabase.from('idof_entries').select(`*, ${IDOF_INFORMED_BY_EMBED}`).eq('id', idofId).maybeSingle(),
    // Live posts + IDOF ledger for the before-save preview (Task 10) —
    // loadPreviewData degrades to `{ ..., failed: true }` on its own failed
    // read (IdofEntryForm renders a muted "couldn't load" line for it) rather
    // than throwing, so it's excluded from this page's own hard-throw error
    // handling below. Shares its actual queries with IdofMismatchWidget's
    // loadIdofMatchState (just below) via loadSitePostsAndIdofs's
    // per-request cache() — not a duplicate read of the same two tables.
    loadPreviewData(id),
    // Chips for Reported by / Received by (degrades to empty lists, never throws)
    // and the signed-in admin's name for the "Me" chip.
    loadPaperTrailSuggestions(id),
    getMyProfile(),
  ])
  if (detachmentErr || entryErr) {
    const err = detachmentErr ?? entryErr
    console.error('[idof-edit] load failed', {
      id, idofId,
      code: err?.code, message: err?.message, details: err?.details,
    })
    throw new Error(`Failed to load IDOF ${idofId}: ${err?.message ?? 'unknown error'}`)
  }
  if (!detachment || !entry) notFound()

  const entryTyped = entry as IdofEntry
  const reportedByEmployee = entryTyped.reported_by_employee_id
    ? await getEmployeeById(entryTyped.reported_by_employee_id)
    : null
  const reportedByLabel = reportedByEmployee?.full_name ?? undefined

  return (
    <div className="p-6">
      <BreadcrumbName value={id} label={(detachment as { name: string }).name} />
      <BreadcrumbName value={idofId} label={entryTyped.post_assignment ? `${entryTyped.post_assignment} (${entryTyped.start_date})` : null} />
      <h1 className="text-xl font-bold text-gray-900 mb-6">Edit Authorized Manhour</h1>
      <div className="space-y-6">
        <IdofMismatchWidget detachmentId={id} />
        <IdofEntryForm
          action={updateIdof.bind(null, id, idofId)}
          detachmentId={id}
          detachmentName={(detachment as { name: string }).name}
          storeStatus={(detachment as { status?: string }).status ?? null}
          defaultValues={entryTyped}
          livePosts={previewData.live}
          ledger={previewData.ledger}
          previewFailed={previewData.failed}
          editingId={idofId}
          todayStr={getRequestTodayPHT()}
          userId={user!.id}
          reportedByLabel={reportedByLabel}
          reporterSuggestions={paperTrail.reporters}
          receiverSuggestions={paperTrail.receivers}
          currentUserName={myProfile?.full_name ?? null}
          informedBy={informedByName(entry)}
        />
      </div>
    </div>
  )
}
