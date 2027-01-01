// Server-side reader for the import-history panel. mcdo_store_imports is
// admin-only (RLS) and not in the generated Database type, so we use the
// service-role admin client + (admin as any). Callers MUST be admin-gated.
// Returns a client-safe shape (no parsed_payload, no file_path).

type AdminClient = ReturnType<typeof import('@/lib/supabase/admin').createAdminClient>

export type ImportHistoryRow = {
  id: string
  sourceQuarter: string
  importedByName: string
  status: string
  /** `recoded` is a SUBSET of changed/reopened (stores that kept their record under a new chart code); 0 for imports before the count existed. */
  counts: { new: number; changed: number; closed: number; reopened: number; recoded: number }
  hasFile: boolean
  createdAt: string
  committedAt: string | null
  revertable: boolean
  /** When the uploaded file was saved (ISO), from the workbook / browser / file name; null = unknown. */
  fileSavedAt: string | null
  /** For a 'superseded' row (a half-applied import a later one folded in): the quarter of that import, or null
   *  when it is not in this page. */
  foldedIntoQuarter: string | null
  /** A preview that already holds an Undo record: the old app's confirm stopped half-way (nothing writes one now). It blocks new imports until discarded. */
  stoppedHalfway: boolean
}

/** A failed read throws to the reports error boundary (logged with a constant message): never "no imports" or an "Unknown" importer. */
function must<T>(res: { data: T | null; error: { code?: string } | null }, kind: string): T | null {
  if (res.error) {
    console.error('[mcdo-import-history] read failed', { kind, code: res.error.code })
    throw new Error('Could not load the import history')
  }
  return res.data
}

type Raw = {
  id: string; source_quarter: string; imported_by: string | null
  status: string; counts: Record<string, number> | null
  file_path: string | null; created_at: string; committed_at: string | null
  file_saved_at: string | null; superseded_by: string | null
}

// Only the JSON paths needed from the two heavy columns, never parsed_payload / pre_image themselves.
const HISTORY_COLS = 'id, source_quarter, imported_by, status, counts, file_path, created_at, committed_at, file_saved_at:parsed_payload->>fileSavedAt, superseded_by:pre_image->>supersededBy'

export async function loadImportHistory(admin: AdminClient, limit = 20): Promise<ImportHistoryRow[]> {
  const data = must(await (admin as any)
    .from('mcdo_store_imports')
    .select(HISTORY_COLS)
    .order('created_at', { ascending: false })
    .limit(limit), 'list')
  const recent = (data ?? []) as Raw[]

  // The single undoable import = newest COMMITTED row that carries a pre_image —
  // mirrors revertImport's own gate exactly. Ordered by committed_at (not the
  // list's created_at) because "last import" means last FINALISED, not last
  // started. Page-independent (own limit-1 query, not the `rows` window) and
  // selects only `id` to skip the heavy pre_image blob. Caveat: if this row sits
  // beyond the `limit` page it just won't render an Undo button (safe — a false
  // negative never mis-fires a revert); surfacing buried committed rows is a
  // separate pagination concern.
  const revData = must(await (admin as any)
    .from('mcdo_store_imports')
    .select('id')
    .eq('status', 'committed')
    .not('pre_image', 'is', null)
    .not('committed_at', 'is', null)
    .order('committed_at', { ascending: false })
    .limit(1), 'revertable')
  const revertableId = ((revData ?? []) as { id: string }[])[0]?.id ?? null

  // Every preview holding a pre-image blocks Confirm (mcdo_import_commit and discardImport use this same predicate), so each one gets a Discard button
  // however old it is: loaded on its own, never limited to the newest rows.
  const blockData = must(await (admin as any)
    .from('mcdo_store_imports')
    .select(HISTORY_COLS)
    .eq('status', 'preview')
    .not('pre_image', 'is', null)
    .order('created_at', { ascending: false }), 'blocking')
  const blocking = (blockData ?? []) as Raw[]
  const blockingIds = new Set(blocking.map((r) => r.id))
  const shown = new Set(recent.map((r) => r.id))
  const rows = [...recent, ...blocking.filter((r) => !shown.has(r.id))]
    .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))

  const ids = [...new Set(rows.map((r) => r.imported_by).filter(Boolean))] as string[]
  const names = new Map<string, string>()
  if (ids.length) {
    // pii-read: service-role — the import page passes createAdminClient() behind its page gate
    const profs = must(await (admin as any).from('profiles').select('id, full_name, email').in('id', ids), 'profiles')
    for (const p of (profs ?? []) as { id: string; full_name: string | null; email: string | null }[]) {
      names.set(p.id, p.full_name || p.email || 'Unknown')
    }
  }

  const quarterById = new Map(rows.map((r) => [r.id, r.source_quarter]))
  return rows.map((r) => {
    const c = r.counts ?? {}
    return {
      id: r.id,
      sourceQuarter: r.source_quarter,
      importedByName: (r.imported_by && names.get(r.imported_by)) || 'Unknown',
      status: r.status,
      counts: {
        new: c.new ?? 0,
        changed: (c.changedClean ?? 0) + (c.changedConflict ?? 0),
        closed: c.closed ?? 0,
        reopened: c.reopened ?? 0,
        recoded: c.recoded ?? 0,
      },
      hasFile: !!r.file_path,
      createdAt: r.created_at,
      committedAt: r.committed_at,
      revertable: r.id === revertableId,
      fileSavedAt: r.file_saved_at ?? null,
      stoppedHalfway: blockingIds.has(r.id),
      foldedIntoQuarter: r.status === 'superseded' && r.superseded_by ? (quarterById.get(r.superseded_by) ?? null) : null,
    }
  })
}
