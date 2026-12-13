'use client'
// A small button that opens a short-lived signed URL for an AWOL letter/proof
// PDF in a new tab. The underlying actions are already deployment-gated and
// return null when denied (defense in depth); the parent only renders this when
// canViewLetters is true.
import { useState } from 'react'
import { toast } from 'sonner'
import { openPendingTab } from '@/lib/ui/new-tab-fallback'
import { getSignedLetterUrl } from '@/app/dashboard/admin/deployment/awol-notices/batch/actions'
import { getNoticeProofUrl } from '@/app/dashboard/admin/deployment/awol-notices/actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { actionFailureText } from '@/lib/ui/failure-text'

export default function NoticePdfLink({
  path,
  kind,
  label,
}: {
  path: string
  kind: 'letter' | 'proof'
  label: string
}) {
  const [loading, setLoading] = useState(false)
  async function open() {
    if (loading) return
    setLoading(true)
    const tab = openPendingTab() // inside the click, before the signing call (a late window.open is dropped by the pop-up blocker)
    try {
      const url = kind === 'proof' ? await getNoticeProofUrl(path) : await getSignedLetterUrl(path)
      tab.show(url, 'That file is not available.', kind)
    } catch (e) {
      toast.error(actionFailureText(e, 'Could not open the file.'))
    } finally {
      tab.cancel()
      setLoading(false)
    }
  }
  return (
    <button
      type="button"
      onClick={open}
      disabled={loading}
      className={cn('ml-1 inline-flex items-center text-[11px] font-medium text-blue-600 hover:underline disabled:opacity-50', TAP_MD)}
    >
      {loading ? 'Opening…' : label}
    </button>
  )
}
