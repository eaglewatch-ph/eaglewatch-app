// app/dashboard/admin/website-leads/trash/page.tsx
//
// Recovery surface for deleted Website Leads. Deliberately NOT a QueuePageShell
// instance: there's no status taxonomy, no filters and no bulk workflow here —
// it's a flat, rarely-visited list with two actions per row. A full shell config
// would be more code for less fit.

import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import TrashClient, { type TrashRow } from './TrashClient'

export const metadata = { title: 'Website Leads — Trash' }
export const dynamic = 'force-dynamic'

const MAX_ROWS = 200

// Mirrors prune_website_leads_trash() — default 90, clamped 7..730, overridable
// via the app_setting. Read here so the page states the real window rather than
// a hardcoded number that could drift from the job.
const DEFAULT_RETENTION_DAYS = 90
const RETENTION_MIN = 7
const RETENTION_MAX = 730

function parseRetentionDays(raw: unknown): number {
  const n = typeof raw === 'string' && /^\d+$/.test(raw) ? parseInt(raw, 10) : DEFAULT_RETENTION_DAYS
  return Math.min(RETENTION_MAX, Math.max(RETENTION_MIN, n))
}

export default async function WebsiteLeadsTrashPage() {
  await requireAdminSection('website-leads')
  const access = await getAdminAccess()
  const supabase = await createClient()

  const [{ data, error }, { data: retentionRow }] = await Promise.all([
    (supabase as any)
      .from('website_leads_trash')
      .select('id, source_table, lead_id, label, status, lead_created_at, deleted_at, deleted_by')
      .order('deleted_at', { ascending: false })
      .order('id', { ascending: true }) // unique tiebreak
      .limit(MAX_ROWS),
    (supabase as any)
      .from('app_settings')
      .select('value')
      .eq('key', 'website_leads.trash_retention_days')
      .maybeSingle(),
  ])

  const retentionDays = parseRetentionDays(retentionRow?.value)

  const raw = (data ?? []) as {
    id: string; source_table: string; lead_id: string; label: string | null
    status: string | null; lead_created_at: string | null; deleted_at: string
    deleted_by: string | null
  }[]

  // Resolve who deleted each entry in one bounded, chunked query.
  const deleterIds = [...new Set(raw.map((r) => r.deleted_by).filter((x): x is string => !!x))]
  const nameById = new Map<string, string>()
  if (deleterIds.length > 0) {
    const people = await selectInChunks<{ id: string; first_name: string | null; last_name: string | null; full_name: string | null; email: string | null }>(
      deleterIds,
      (chunk) => (supabase as any).from('profiles').select('id, first_name, last_name, full_name, email').in('id', chunk),
    )
    for (const p of people) {
      nameById.set(
        p.id,
        p.full_name?.trim() || [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || p.email || 'Admin',
      )
    }
  }

  const rows: TrashRow[] = raw.map((r) => ({
    id: r.id,
    kind: r.source_table === 'website_applications' ? 'application' : 'inquiry',
    label: r.label,
    status: r.status,
    leadCreatedAt: r.lead_created_at,
    deletedAt: r.deleted_at,
    deletedByName: r.deleted_by ? (nameById.get(r.deleted_by) ?? 'Admin') : null,
  }))

  // Restore / purge are Super Admin + Dept Manager only, matching the delete
  // gate that put the row here in the first place.
  const canManage = !!access && (access.isSuperAdmin || access.isDepartmentManager)

  return (
    <div className={cn(DOCUMENT_PAGE, 'py-6 space-y-4')}>
      <div className="space-y-1">
        <h1 className="text-xl font-semibold text-gray-900">Trash</h1>
        <p className="text-sm text-gray-600">
          Deleted leads are kept here so they can be put back. Restoring returns the lead
          with its original status, assignee and history intact. Anything left here longer
          than <strong>{retentionDays} days</strong> is purged automatically.
        </p>
      </div>

      {error ? (
        <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          Could not load the trash: {error.message}
        </p>
      ) : (
        <TrashClient rows={rows} canManage={canManage} truncated={rows.length >= MAX_ROWS} />
      )}
    </div>
  )
}
