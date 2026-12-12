'use client'

import { useState, useTransition } from 'react'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import EagerUploader from '@/components/reports/EagerUploader'
import { setIasGuardExplanation } from './actions'
import { AttachmentLink } from './CaseLinks'
import { iasAttachmentHref } from '@/lib/movements/attachment-ref'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/**
 * Drawer control for attaching the guard's uploaded written explanation (hard
 * copy) to an IAS case. Mirrors the RBTD discipline-endorsement uploader: the
 * file uploads eagerly to storage, then "Save" writes the URL to
 * ias_records.guard_explanation_url via the discipline-editor-gated action.
 *
 * Mount with key={iasId} so the optimistic `currentUrl` re-inits per case when
 * the drawer is reused for a different row.
 */
export function GuardExplanationUpload({ iasId, existingUrl, userId }: {
  iasId: string
  existingUrl: string | null
  userId: string
}) {
  const safeRefresh = useSafeRefresh()
  const [currentUrl, setCurrentUrl] = useState<string | null>(existingUrl)
  const [uploaded, setUploaded] = useState<{ url: string | null; pending: boolean; hasError: boolean }>({ url: null, pending: false, hasError: false })
  const [error, setError] = useState<string | null>(null)
  const [savedMsg, setSavedMsg] = useState<string | null>(null)
  const [saving, start] = useTransition()

  function save(url: string | null) {
    setError(null); setSavedMsg(null)
    start(async () => {
      const res = await setIasGuardExplanation({ iasId, url })
      // The action revalidates nothing: the ok path refreshes; a returned error only when an earlier rejected call owes one.
      const refreshOwed = noteServerReached()
      if (!res.ok) { setError(res.error); if (refreshOwed) await safeRefresh({ startTransition: start }); return }
      setCurrentUrl(url)
      setSavedMsg(url ? 'Explanation saved.' : 'Explanation removed.')
      await safeRefresh({ startTransition: start })
    })
  }

  const canSave = !!uploaded.url && !uploaded.pending && !uploaded.hasError

  return (
    <section className="pt-2 border-t">
      <h4 className="text-xs font-semibold text-gray-500 mb-2">Guard&apos;s explanation (hard copy)</h4>
      {currentUrl ? (
        <p className="text-xs text-gray-600 mb-2">
          On file: <AttachmentLink url={iasAttachmentHref(iasId)} /> — uploading a new file below replaces it.
        </p>
      ) : (
        <p className="text-xs text-gray-400 mb-2">No explanation uploaded yet.</p>
      )}

      {/* capture={undefined} → file picker, not camera (admin desktop). */}
      <EagerUploader
        name="guard_explanation_url"
        bucket="movement-documents"
        folder="ias"
        userId={userId}
        accept=".pdf,.jpg,.jpeg,.png,image/*"
        capture={undefined}
        onStateChange={(st) => setUploaded({ url: st.urls[0] ?? null, pending: st.pending, hasError: st.hasError })}
      />

      {error && <p className="mt-1 text-xs text-rose-600">{error}</p>}
      {savedMsg && !error && <p className="mt-1 text-xs text-emerald-600">{savedMsg}</p>}

      <div className="mt-2 flex gap-2">
        <button
          onClick={() => save(uploaded.url)}
          disabled={!canSave || saving}
          className={cn(TAP_MD, 'rounded-md bg-indigo-600 text-white text-sm px-3 py-1.5 disabled:opacity-50')}
        >
          {saving ? 'Saving…' : currentUrl ? 'Replace explanation' : 'Save explanation'}
        </button>
        {currentUrl && (
          <button
            onClick={() => save(null)}
            disabled={saving}
            className={cn(TAP_MD, 'rounded-md border border-gray-300 text-gray-600 text-sm px-3 py-1.5 hover:bg-gray-50 disabled:opacity-50')}
          >
            Remove
          </button>
        )}
      </div>
      <p className="mt-1 text-xs text-gray-400">Upload the guard&apos;s signed written explanation (one document).</p>
    </section>
  )
}
