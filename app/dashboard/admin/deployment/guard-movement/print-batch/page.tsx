import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { GM_READ_FAILED_ERROR, isGmLimitError, resolveGmRows } from '@/lib/movements/resolve-selection'
import { PRINT_BATCH_INVALID_LINK, PRINT_BATCH_SKIPPED_SHOWN, parsePrintBatchParams } from '@/lib/movements/print-batch-url'
import { loadAoPrintBatch, resolveAoSignatureImages } from '../[id]/print/load-print-data'
import BatchPrintView from './BatchPrintView'

export const dynamic = 'force-dynamic'

// Clean document title — what a browser's print header shows if "Headers and footers" is left on.
export const metadata = { title: 'Assignment Orders' }

type SP = { ids?: string | string[]; filter?: string | string[]; excluded?: string | string[] }

function Notice({ children }: { children: React.ReactNode }) {
  return <div className="p-6 text-sm text-gray-500">{children}</div>
}

// The one-window batch print (spec §5.7): the client opens THIS page synchronously inside the Confirm click, and the
// server resolves the rows here. One print root, one print call, N documents (BatchPrintView).
export default async function PrintBatchPage({ searchParams }: { searchParams: Promise<SP> }) {
  // Same gate as the bulk actions that open this page: an admin whose deployment classification is read-only, or any
  // non-admin, cannot print every guard's order. (guard-movement/layout.tsx has already required an admin.)
  // Edit-axis ON PURPOSE (spec §5.7 "same gate as the actions"): the bulk bar that opens this page is edit-only, so a
  // view-only admin never gets here by a button; a hand-typed link is refused the same way.
  const gate = await requireAdminSectionEdit('deployment', 'print guard movement orders')
  if (!gate.ok) return <Notice>{gate.error}</Notice>

  const parsed = parsePrintBatchParams(await searchParams)
  if (!parsed.ok) return <Notice>{PRINT_BATCH_INVALID_LINK}</Notice>

  const supabase = await createClient()
  // Eligibility first, THEN the 200 cap: 250 matching rows of which 3 are printable print 3 and list the rest as skipped.
  const r = await resolveGmRows(supabase, parsed.selection, 'print')
  if (!r.ok) {
    if (isGmLimitError(r.error)) return <BatchPrintView overCap message={r.error} />
    if (r.error === GM_READ_FAILED_ERROR) return <Notice>{GM_READ_FAILED_ERROR}</Notice>
    // A malformed filter (hand-edited link) or any other refusal — never echo raw text.
    return <Notice>{PRINT_BATCH_INVALID_LINK}</Notice>
  }

  const loaded = await loadAoPrintBatch(supabase, r.eligible.map((e) => ({ id: e.id, label: e.label })))
  // The signatures sit in a private bucket the browser cannot read: resolve each unique image ONCE for the whole batch
  // and send data URLs (not one copy per order).
  const signatureImages = await resolveAoSignatureImages(loaded.docs.map((d) => d.props))
  // (Ticked ids with no row any more come back from the resolver as skipped "No longer found" rows.)
  const skipped = [
    ...r.skipped.map((s) => ({ id: s.id, reason: s.reason, ...(s.label ? { label: s.label } : {}) })),
    ...loaded.failed,
  ]
  // A select-all can skip thousands of rows and the view lists only the first PRINT_BATCH_SKIPPED_SHOWN: send the slice plus the total,
  // not the whole list across the server→client boundary.
  return (
    <BatchPrintView
      docs={loaded.docs}
      signatureImages={signatureImages}
      skipped={skipped.slice(0, PRINT_BATCH_SKIPPED_SHOWN)}
      skippedTotal={skipped.length}
    />
  )
}
