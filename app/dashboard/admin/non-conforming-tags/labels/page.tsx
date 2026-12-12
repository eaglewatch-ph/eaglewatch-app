import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { isActiveAccount } from '@/lib/option-lists/active'
import LabelsTable, { type LabelRow } from './LabelsTable'
import LabelsRecentChanges from './LabelsRecentChanges'
import { loadNctTagCounts } from '../load-label-options'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'

export const metadata = { title: 'NC Tag Labels' }


export const dynamic = 'force-dynamic'

export default async function LabelsAdminPage() {
  await requireAdmin()
  // Classification axis, computed ONCE here and threaded down (never
  // re-derived in a child). requireAdmin() above means every viewer is an
  // admin, so bare canEditSection is the right narrowing.
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'human-resources')
  // Recent changes / Undo run on the service key, so they also need an ACTIVE account (the table's own writes use the session).
  const canUndo = canEdit && (await isActiveAccount())
  const supabase = await createClient()

  // Fetch all labels (active + inactive).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: labels, error: labelsErr } = await (supabase as any)
    .from('non_conforming_tag_labels')
    .select('id, label, sort_order, active, system_key')
    .order('sort_order', { ascending: true })
    .order('label', { ascending: true })

  // A failed read is not an empty list: never "No labels yet.".
  if (labelsErr) {
    console.error('[non-conforming-tags] labels read failed', { code: labelsErr.code })
    return (
      <div className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
        <PageHeading title="Manage Labels" />
        <LoadFailedAlert what="the labels" />
      </div>
    )
  }

  // Exact per-label counts from the nct_label_usage RPC (a JS tally over an unpaged tag read stops at PostgREST's 1,000-row cap).
  // null = the read failed: shown as unknown, never as 0.
  const counts = await loadNctTagCounts()

  const rows: LabelRow[] = ((labels ?? []) as { id: string; label: string; sort_order: number; active: boolean; system_key: string | null }[])
    .map(({ system_key, ...l }) => ({ ...l, locked: system_key != null, tag_count: counts ? (counts.get(l.id) ?? 0) : null }))

  return (
    <div className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
      <PageHeading
        title="Manage Labels"
        caption={canEdit
          ? 'Edit labels inline. Changes save on blur. Deactivating a label hides it from the picker without deleting historical tags. Labels with a lock are matched by name in reports and the rehire flag, so they can’t be renamed or deleted.'
          : 'Labels used to classify non-conforming tags, and how many tags reference each one.'}
        secondary={canUndo ? <LabelsRecentChanges /> : undefined}
      />

      <LabelsTable rows={rows} canEdit={canEdit} />
    </div>
  )
}
