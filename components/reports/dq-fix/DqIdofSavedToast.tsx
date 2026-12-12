'use client'
// components/reports/dq-fix/DqIdofSavedToast.tsx
//
// The Fix dialog's "File IDOF" option sends the admin to the detachment's IDOF
// form with fromDq set; saving it redirects back to the client Dashboard tagged
// `?idofSaved=<detachmentId>`. This widget turns that tag into a toast and
// strips it. No router.refresh(): the redirect's own render already loaded the
// fresh Data-quality list.
//
// Same de-dupe reasoning as components/admin/IdofSavedNotice.tsx: the ref stops
// StrictMode's double-invoked effect toasting twice, and is reset when the param
// leaves the URL (the strip below does exactly that) so a SECOND save for the
// same store toasts again instead of no-oping for the life of the page.
import { useEffect, useRef } from 'react'
import { useSearchParams } from 'next/navigation'
import { toast } from 'sonner'
import { useUrlParams } from '@/lib/use-url-params'

export default function DqIdofSavedToast({ storeNames }: { storeNames: Record<string, string> }) {
  const searchParams = useSearchParams()
  const { writeParams } = useUrlParams()
  const detachmentId = searchParams.get('idofSaved')
  const handledRef = useRef<string | null>(null)

  useEffect(() => {
    if (!detachmentId) {
      handledRef.current = null
      return
    }
    if (handledRef.current === detachmentId) return
    handledRef.current = detachmentId
    const name = Object.hasOwn(storeNames, detachmentId) ? storeNames[detachmentId] : 'the store'
    toast.success(`Authorized Manhour saved for ${name} — the list below is up to date.`)
    // The server never reads idofSaved: strip it with a shallow replace (no RSC
    // round-trip, no history entry) so a reload or shared link doesn't re-toast.
    writeParams((sp) => sp.delete('idofSaved'), { shallow: true })
  }, [detachmentId, storeNames, writeParams])

  return null
}
