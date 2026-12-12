import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import NonConformingTagsTable, { type TagRow } from './NonConformingTagsTable'
import FilterBar from './FilterBar'
import { NonConformingNewItemsBanner } from './NonConformingNewItemsBanner'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { getRequestNow } from '@/lib/datetime/request-now'
import { loadProfileNames } from '@/lib/profiles/profile-names'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { errorCode } from '@/lib/deployment-stats/schema-errors'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'

export const metadata = { title: 'Non-Conforming Tags' }


export const dynamic = 'force-dynamic'

interface SearchParams {
  status?: string  // 'open' | 'resolved' | 'all' (default: open)
  label?: string
  employee?: string
  blocks?: string  // 'true' | 'false'
}

export default async function NonConformingTagsListPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>
}) {
  await requireAdmin()
  // Classification axis, computed ONCE here and threaded down (never
  // re-derived in a child). All ten write actions in ./actions.ts pair
  // requireSectionEdit('human-resources'); requireAdmin() above means every
  // viewer is an admin, so bare canEditSection is the right narrowing.
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'human-resources')
  const params = await searchParams
  const status = params.status ?? 'open'
  const labelId = params.label ?? ''
  const employeeId = params.employee ?? ''
  const blocksOnly = params.blocks === 'true'

  const supabase = await createClient()

  // The status / label / employee / blocks filters run in the query, so the read stays small and never hits PostgREST's 1,000-row cap
  // on a growing history; fetchAllRows pages whatever remains (id tiebreak: tag_date is not unique).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const applyFilters = (query: any) => {
    if (status === 'open') query = query.is('resolved_at', null)
    if (status === 'resolved') query = query.not('resolved_at', 'is', null)
    if (labelId) query = query.eq('label_id', labelId)
    if (employeeId) query = query.eq('employee_id', employeeId)
    if (blocksOnly) query = query.eq('blocks_assignment_orders', true)
    return query.order('tag_date', { ascending: false })
  }

  // Fetch tags with the label + employee embeds. If embeds fail we fall back to lookups below. The tagger / resolver
  // names are NOT embedded: tagged_by / resolved_by reference auth.users, not profiles (no relationship, PGRST200),
  // so they are resolved by id after the rows are loaded.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let rowsRaw: any[]
  try {
    rowsRaw = await fetchAllRows<any>(() =>
      applyFilters(
        (supabase as any)
          .from('non_conforming_tags')
          .select(`*,
      label:non_conforming_tag_labels(id, label),
      employee:employees(id, full_name, guard_code)`),
      ),
    )
  } catch (embedErr) {
    // Fallback to simpler query without embeds and look up references manually.
    console.error('[non-conforming-tags] embedded read failed; falling back to lookups', { code: errorCode(embedErr) })
    try {
      rowsRaw = await fetchAllRows<any>(() => applyFilters((supabase as any).from('non_conforming_tags').select('*')))
      const labelIds = [...new Set(rowsRaw.map((r) => r.label_id).filter(Boolean))] as string[]
      const empIds = [...new Set(rowsRaw.map((r) => r.employee_id).filter(Boolean))] as string[]

      // Chunked so a long id list never reaches the URL-length truncation (h12); a failed chunk throws instead of dropping rows.
      const [labelRows, empRows] = await Promise.all([
        selectAllInChunks<any>(labelIds, (chunk) => (supabase as any).from('non_conforming_tag_labels').select('id, label').in('id', chunk)),
        selectAllInChunks<any>(empIds, (chunk) => (supabase as any).from('employees').select('id, full_name, guard_code').in('id', chunk)),
      ])
      const lblMap = new Map(labelRows.map((l: any) => [l.id, l]))
      const empMap = new Map(empRows.map((e: any) => [e.id, e]))
      rowsRaw = rowsRaw.map((r) => ({
        ...r,
        label: lblMap.get(r.label_id) ?? null,
        employee: empMap.get(r.employee_id) ?? null,
      }))
    } catch (e) {
      // A failed read is a failure, never an empty "no tags" list.
      console.error('[non-conforming-tags] plain read failed', { code: errorCode(e) })
      return (
        <div className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
          <PageHeading title="Non-Conforming Tags" />
          <LoadFailedAlert what="the non-conforming tags" />
        </div>
      )
    }
  }

  const userNames = await loadProfileNames(supabase, [
    ...rowsRaw.map((r: any) => r.tagged_by as string | null),
    ...rowsRaw.map((r: any) => r.resolved_by as string | null),
  ])

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: labels, error: labelsErr } = await (supabase as any)
    .from('non_conforming_tag_labels')
    .select('id, label')
    .eq('active', true)
    .order('sort_order', { ascending: true })
    .order('label', { ascending: true })
  if (labelsErr) console.error('[non-conforming-tags] label filter read failed', { code: labelsErr.code })

  // The `employee` param is a deep link from the guard's profile card. It's not
  // in FilterBar, so without a visible chip the list silently shows one guard's
  // tags and reads like the whole dashboard went empty.
  let scopedEmployee: { full_name: string | null; guard_code: string | null } | null = null
  let scopedErr = false
  if (employeeId) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any)
      .from('employees')
      .select('full_name, guard_code')
      .eq('id', employeeId)
      .maybeSingle()
    if (error) {
      console.error('[non-conforming-tags] scoped guard read failed', { code: error.code })
      scopedErr = true
    }
    scopedEmployee = data ?? null
  }

  // Same URL minus the employee scope — keeps whatever else is filtered.
  const clearEmployeeParams = new URLSearchParams()
  if (status !== 'open') clearEmployeeParams.set('status', status)
  if (labelId) clearEmployeeParams.set('label', labelId)
  if (blocksOnly) clearEmployeeParams.set('blocks', 'true')
  const clearEmployeeHref = clearEmployeeParams.toString()
    ? `/dashboard/admin/non-conforming-tags?${clearEmployeeParams.toString()}`
    : '/dashboard/admin/non-conforming-tags'

  const rows: TagRow[] = rowsRaw.map((r: any) => ({
    id: r.id,
    employee_id: r.employee_id,
    employee_name: r.employee?.full_name ?? null,
    employee_guard_code: r.employee?.guard_code ?? null,
    label_text: r.label?.label ?? '—',
    tag_date: r.tag_date,
    target_date: r.target_date,
    resolved_at: r.resolved_at,
    resolved_by_name: (r.resolved_by ? userNames.get(r.resolved_by) : null) ?? null,
    tagged_by_name: (r.tagged_by ? userNames.get(r.tagged_by) : null) ?? null,
    blocks_assignment_orders: !!r.blocks_assignment_orders,
  }))

  // A filter narrowing the list (anything but the default open view) makes an empty result "no match", not "nothing yet".
  const filtered = status === 'resolved' || !!labelId || !!employeeId || blocksOnly
  const clearFiltersHref = filtered ? '/dashboard/admin/non-conforming-tags' : undefined
  // Only an editor can add a tag (the profile's Add tag link is hidden for everyone else), so a viewer is not sent there.
  const ADD_HINT = canEdit ? " To add a tag, open the guard's profile." : ''

  return (
    <div className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
      <NonConformingNewItemsBanner />
      <PageHeading
        title="Non-Conforming Tags"
        caption={`Open issues attached to guards. Tags can stop assignment orders until resolved.${ADD_HINT}`}
        secondary={(
          <Button asChild variant="outline" className={TAP_MD}>
            {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
            <Link href="/dashboard/admin/non-conforming-tags/labels">Manage labels</Link>
          </Button>
        )}
      />

      {labelsErr && <LoadFailedAlert what="the label filter" />}
      {scopedErr && <LoadFailedAlert what="the guard's name" />}

      {employeeId && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">Showing tags for</span>
          <span className="inline-flex items-center gap-2 rounded-full border bg-card px-3 py-1">
            <Link
              href={`/dashboard/admin/human-resources/employees/${employeeId}`}
              className={cn(TAP_MD, 'inline-flex items-center font-medium text-link hover:underline')}
            >
              {scopedEmployee?.full_name ?? 'This guard'}
            </Link>
            {scopedEmployee?.guard_code && (
              <span className="font-mono text-xs text-muted-foreground">{scopedEmployee.guard_code}</span>
            )}
            <Link
              href={clearEmployeeHref}
              aria-label="Show tags for all guards"
              title="Show tags for all guards"
              className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center text-muted-foreground hover:text-foreground')}
            >
              ✕
            </Link>
          </span>
        </div>
      )}

      <FilterBar
        labels={(labels ?? []) as { id: string; label: string }[]}
        initial={{ status, label: labelId, blocks: blocksOnly ? 'true' : '' }}
      />

      <NonConformingTagsTable
        rows={rows}
        showGuardColumn
        showBulkActions
        canEdit={canEdit}
        nowMs={getRequestNow()}
        emptyMessage={`${status === 'all' ? 'No tags yet.' : 'No open tags.'}${ADD_HINT}`}
        clearFiltersHref={clearFiltersHref}
      />
    </div>
  )
}
