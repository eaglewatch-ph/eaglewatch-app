import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import NonConformingTagForm from '../NonConformingTagForm'
import { updateNonConformingTag } from '../actions'
import HistorySection, { type AuditRow } from './HistorySection'
import ResolveReopenButton from './ResolveReopenButton'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { isActiveAccount } from '@/lib/option-lists/active'
import { loadNctLabelOptions } from '../load-label-options'
import { loadProfileNames } from '@/lib/profiles/profile-names'
import { isUuid } from '@/lib/uuid'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'

export const metadata = { title: 'Non-Conforming Tag' }


export const dynamic = 'force-dynamic'

export default async function EditNonConformingTagPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireAdmin()
  // Classification axis, computed ONCE here and threaded down (never
  // re-derived in a child). This page stays REACHABLE when read-only — unlike
  // new/page.tsx it has real content to read (the tag plus its audit history),
  // and the list's row menu links here as "View".
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'human-resources')
  const { id } = await params
  // A malformed id would make the read error out (and offer a Retry that can never work): it is a missing tag.
  if (!isUuid(id)) notFound()
  const supabase = await createClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: tag, error: tagErr } = await (supabase as any)
    .from('non_conforming_tags')
    .select(`*,
      label:non_conforming_tag_labels(id, label),
      employee:employees(id, full_name, guard_code)`)
    .eq('id', id)
    .maybeSingle()

  // A failed read is not a missing tag: say so, never "Page not found".
  if (tagErr) {
    console.error('[non-conforming-tags] tag read failed', { code: tagErr.code })
    return (
      <div className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
        <PageHeading title="Non-Conforming Tag" />
        <LoadFailedAlert what="this tag" />
      </div>
    )
  }
  if (!tag) notFound()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [{ data: labels, error: labelsErr }, { data: audits, error: auditsErr }, { options: labelOptions, degraded: labelsDegraded }, activeAccount, creatorNames] = await Promise.all([
    // Every label (active or not): the audit history names old and turned-off ones too.
    (supabase as any)
      .from('non_conforming_tag_labels')
      .select('id, label')
      .order('sort_order', { ascending: true })
      .order('label', { ascending: true }),
    (supabase as any)
      .from('non_conforming_tag_audits')
      .select('*')
      .eq('tag_id', id)
      .order('changed_at', { ascending: false }),
    // The picker's options: ACTIVE labels with counts, lock flags and the admins' order. A failed read degrades.
    loadNctLabelOptions(),
    isActiveAccount(),
    // "Added by" is the person who SAVED the tag (tagged_by), the same name the list shows, never the viewer.
    loadProfileNames(supabase, [tag.tagged_by]),
  ])

  // Build label_id -> label map for the audit-history rendering.
  const labelMap: Record<string, string> = {}
  for (const l of (labels ?? []) as { id: string; label: string }[]) labelMap[l.id] = l.label

  // Resolve actor names for each audit row in one query.
  const actorIds = [...new Set(((audits ?? []) as { changed_by: string | null }[])
    .map((a) => a.changed_by).filter((x): x is string => !!x))]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: actors, error: actorsErr } = actorIds.length
    ? await (supabase as any).from('profiles').select('id, full_name').in('id', actorIds)
    : { data: [] }
  // Any failed history read (entries, label names, actor names) shows one alert, never raw ids or a blank "by".
  const historyFailed = !!(labelsErr || auditsErr || actorsErr)
  if (historyFailed) console.error('[non-conforming-tags] history read failed', { labelsCode: labelsErr?.code, auditsCode: auditsErr?.code, actorsCode: actorsErr?.code })
  const actorMap = new Map<string, string>(
    ((actors ?? []) as { id: string; full_name: string | null }[])
      .map((a) => [a.id, a.full_name ?? ''])
  )

  const auditRows: AuditRow[] = ((audits ?? []) as any[]).map((r) => ({
    id: r.id,
    action: r.action,
    changed_at: r.changed_at,
    actor_name: r.changed_by ? actorMap.get(r.changed_by) ?? null : null,
    before_data: r.before_data,
    after_data: r.after_data,
  }))

  const taggedByLabel = (tag.tagged_by ? creatorNames.get(tag.tagged_by) : null) ?? '—'

  return (
    <div className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
      <BreadcrumbName value={id} label={tag.employee?.full_name} />
      <PageHeading
        title={canEdit ? 'Edit Non-Conforming Tag' : 'Non-Conforming Tag'}
        caption={tag.employee
          ? `For ${tag.employee.full_name}${tag.employee.guard_code ? ` (#${tag.employee.guard_code})` : ''}`
          : undefined}
        action={<ResolveReopenButton id={id} isResolved={!!tag.resolved_at} canEdit={canEdit} />}
      />

      <NonConformingTagForm
        action={updateNonConformingTag.bind(null, id)}
        guard={tag.employee as { id: string; full_name: string | null; guard_code: string | null }}
        // The tag's own label text: shown (as "not in list") when that label is turned off, or the list did not load.
        labels={labelOptions}
        labelsDegraded={labelsDegraded}
        currentLabelText={tag.label?.label}
        canEditLabels={canEdit && activeAccount}
        tagId={id}
        defaultValues={{
          label_id: tag.label_id,
          target_date: tag.target_date,
          action_taken: tag.action_taken,
          person_responsible: tag.person_responsible,
          remarks: tag.remarks,
          blocks_assignment_orders: tag.blocks_assignment_orders,
          tag_date: tag.tag_date,
        }}
        taggedByLabel={taggedByLabel}
        isEdit
        canEdit={canEdit}
        today={getRequestTodayPHT()}
      />

      <div className="max-w-2xl">
        <HistorySection rows={auditRows} labelMap={labelMap} loadFailed={historyFailed} />
      </div>
    </div>
  )
}
