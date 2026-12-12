// app/dashboard/admin/manhour/archive/page.tsx
import { FolderArchive } from 'lucide-react'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { fileKindOf } from '@/lib/manhour/documents'
import ArchiveFilters from './ArchiveFilters'
import ArchiveTable, { type ArchiveRow } from './ArchiveTable'
import UploadButton from './UploadButton'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'

export const metadata = { title: 'Document Archive' }


export const dynamic = 'force-dynamic'

const PAGE_SIZE = 25
const DOC_TYPES = ['dmc', 'dar', 'other'] as const
const SOURCES = ['archived', 'live'] as const

type RawRow = {
  id: string
  source: 'archived' | 'live'
  detachment_id: string | null
  detachment_name: string | null
  doc_type: 'dmc' | 'dar' | 'other'
  period_label: string | null
  period_start: string | null
  period_end: string | null
  file_path: string
  bucket: string
  display_name: string | null
  occurred_at: string
  actor_id: string | null
  notes: string | null
  signed: boolean | null
  dmc_period_type: string | null
  voidable: boolean
}

export default async function ArchivePage({
  searchParams,
}: {
  searchParams: Promise<{ source?: string; det?: string; type?: string; q?: string; page?: string }>
}) {
  await requireAdmin()
  // Classification axis, computed ONCE here and threaded down. recordUploadedDocument
  // and voidDocument both pair requireAdmin with requireSectionEdit('manhour'), so a
  // read-only-manhour admin would otherwise get live Upload / Void controls that fail
  // on click. requireAdmin() above means every viewer is an admin, so bare
  // canEditSection is the right narrowing.
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'manhour')
  // The 'Live' rows are the system-generated DMC sheets (dmc_documents, bucket 'dmc-documents'): their list and files follow the DMC section's own
  // view right ('manhour-dmc'), not just this page's parent key, so an admin barred from that section does not see them here (#3175).
  const canViewDmc = canViewSection(access, 'manhour-dmc')

  const params = await searchParams
  const source = SOURCES.includes(params.source as (typeof SOURCES)[number])
    ? (params.source as (typeof SOURCES)[number]) : ''
  const det = params.det?.trim() || ''
  const type = DOC_TYPES.includes(params.type as (typeof DOC_TYPES)[number])
    ? (params.type as (typeof DOC_TYPES)[number]) : ''
  const q = params.q?.trim() || ''
  const page = Math.max(1, parseInt(params.page ?? '1', 10) || 1)
  const from = (page - 1) * PAGE_SIZE
  const to = from + PAGE_SIZE - 1

  // Admin (service-role) client — the page is requireAdmin; the view unions
  // manhour_documents + dmc_documents. The dmc_documents half is left out below
  // unless the viewer may see the 'manhour-dmc' section (the service role has no RLS).
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = admin as any

  let query = sb
    .from('v_manhour_archive')
    .select(
      'id, source, detachment_id, detachment_name, doc_type, period_label, period_start, period_end, file_path, bucket, display_name, occurred_at, actor_id, notes, signed, dmc_period_type, voidable',
      { count: 'exact' },
    )

  if (!canViewDmc) query = query.neq('bucket', 'dmc-documents')
  if (source) query = query.eq('source', source)
  if (det) query = query.eq('detachment_id', det)
  if (type) query = query.eq('doc_type', type)
  // Escape LIKE metacharacters so a literal '_'/'%' in a period code matches literally.
  if (q) query = query.ilike('period_label', `%${q.replace(/[%_\\]/g, '\\$&')}%`)

  query = query.order('occurred_at', { ascending: false }).range(from, to)

  const { data: rawRows, count } = await query
  const raws = (rawRows ?? []) as RawRow[]
  const total = count ?? 0
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  // Batched actor-name resolution: employees(user_id, full_name) then profiles(id, email).
  const actorIds = [...new Set(raws.map((r) => r.actor_id).filter((x): x is string => !!x))]
  const actorNames = new Map<string, string>()
  if (actorIds.length > 0) {
    const { data: emps } = await sb.from('employees').select('user_id, full_name').in('user_id', actorIds)
    for (const e of (emps ?? []) as Array<{ user_id: string | null; full_name: string | null }>) {
      if (e.user_id && e.full_name) actorNames.set(e.user_id, e.full_name)
    }
    const missing = actorIds.filter((id) => !actorNames.has(id))
    if (missing.length > 0) {
      const { data: profs } = await sb.from('profiles').select('id, email').in('id', missing)
      for (const p of (profs ?? []) as Array<{ id: string | null; email: string | null }>) {
        if (p.id && p.email) actorNames.set(p.id, p.email)
      }
    }
  }

  const rows: ArchiveRow[] = raws.map((r) => ({
    id: r.id,
    source: r.source,
    detachmentName: r.detachment_name ?? '—',
    docType: r.doc_type,
    dmcPeriodType: r.dmc_period_type,
    periodLabel: r.period_label ?? '—',
    periodStart: r.period_start,
    periodEnd: r.period_end,
    displayName: r.display_name ?? '(file)',
    // file_path is still SELECTed — fileKindOf needs the extension to pick the
    // PDF preview vs a new tab — but it is not forwarded to the client row.
    fileKind: fileKindOf(r.file_path),
    occurredAt: r.occurred_at,
    actorName: (r.actor_id && actorNames.get(r.actor_id)) || '—',
    notes: r.notes,
    signed: r.signed,
    voidable: r.voidable,
  }))

  // Resolve the selected detachment's name for the picker's defaultLabel.
  let detLabel = ''
  if (det) {
    const fromRows = raws.find((r) => r.detachment_id === det)
    if (fromRows) detLabel = fromRows.detachment_name ?? ''
    else {
      const { data: detRow } = await sb.from('detachments').select('name').eq('id', det).maybeSingle()
      detLabel = (detRow as { name: string | null } | null)?.name ?? ''
    }
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-900">
            <FolderArchive className="h-6 w-6 text-indigo-600" aria-hidden />
            Document Archive
          </h1>
          <p className="text-sm text-gray-500 mt-1 max-w-2xl">
            Uploaded historical &amp; external DMC/DAR files (Archived) plus system-generated DMCs
            (Live), in one place. Filter by source, detachment, type, or period.
          </p>
        </div>
        {/* Upload is a pure write entry point — hidden outright for a read-only
            classification rather than opening a dialog that can never commit. */}
        {canEdit && <UploadButton />}
      </div>

      <ArchiveFilters source={source} det={det} detLabel={detLabel} type={type} q={q} />

      <ArchiveTable rows={rows} source={source} det={det} type={type} q={q} page={page} pageSize={PAGE_SIZE} totalPages={totalPages} total={total} canEdit={canEdit} />
    </div>
  )
}
