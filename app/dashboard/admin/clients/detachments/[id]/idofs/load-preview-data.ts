// app/dashboard/admin/clients/detachments/[id]/idofs/load-preview-data.ts — server-only.
//
// The site's live posts + full IDOF ledger for the IDOF entry form's
// before-save preview (Task 10, preview.ts), via the shared cached reader
// (lib/post-proposals/read.ts:loadSitePostsAndIdofs) — on the edit page this
// runs alongside IdofMismatchWidget's own loadIdofMatchState call for the
// same detachmentId, and React's cache() collapses the two into one pair of
// queries instead of reading detachment_posts/idof_entries twice.
//
// A failed read degrades to `{ live: [], ledger: [], failed: true }` rather
// than failing the whole page — NOT the same rendering as
// IdofMismatchWidget (that catches its own throw and swaps in a full
// "Couldn't load the IDOF comparison" card); this is a lighter-weight
// signal threaded through to IdofEntryForm, which shows a single muted line
// instead of the multi-line comparison and still lets the admin save
// normally. Same PRINCIPLE (never fail the page over a comparison read,
// never go silent about it), different UI.
import 'server-only'
import { loadSitePostsAndIdofs } from '@/lib/post-proposals/read'
import type { LivePost } from '@/lib/post-proposals/types'
import type { IdofEntry } from '@/types/master-lists'

export type PreviewData = { live: LivePost[]; ledger: IdofEntry[]; failed: boolean }

export async function loadPreviewData(detachmentId: string): Promise<PreviewData> {
  try {
    const { live, ledger, postsError, idofError } = await loadSitePostsAndIdofs(detachmentId)
    if (postsError || idofError) {
      console.error('[idof-form-preview] load failed', { detachmentId, error: postsError ?? idofError })
      return { live: [], ledger: [], failed: true }
    }
    return { live, ledger, failed: false }
  } catch (err) {
    console.error('[idof-form-preview] load threw', { detachmentId, error: err })
    return { live: [], ledger: [], failed: true }
  }
}
