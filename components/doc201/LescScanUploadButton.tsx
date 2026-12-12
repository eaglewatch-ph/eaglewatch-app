'use client'

// "Upload licence scan" on the LESC row (plan rev 2 P2-6 / T6): uploads the file to storage under a fresh UUID key (upsert:false, so scan
// history can keep older objects), then calls uploadLicenseScan, which is a compare-and-swap on the licence generation the page was
// rendered with. A definite refusal removes the just-uploaded object; an uncertain one keeps it (the row may point at it).

import { useRef, useState } from 'react'
import { toast } from 'sonner'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/button'
import { uploadLicenseScan } from '@/lib/employees/documents'
import { DOCUMENT_FILE_ACCEPT, buildDocumentObjectKey, validateDocumentFile } from '@/lib/employees/document-file'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, failedText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'

const BUCKET = 'employee-documents'

export default function LescScanUploadButton({ employeeId, licenseTypeId, licenseExpiry, licenseGeneration, hasScan }: {
  employeeId: string
  /** document_types.id of the Security License type (the storage key folder). */
  licenseTypeId: string
  licenseExpiry: string | null
  licenseGeneration: string | null
  hasScan: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)

  async function onPick(file: File | undefined) {
    if (!file || busy) return
    const valid = validateDocumentFile({ type: file.type, size: file.size })
    if (!valid.ok) { toast.error(valid.error); return }
    setBusy(true)
    const key = buildDocumentObjectKey(employeeId, licenseTypeId, file.name)
    const supabase = createClient()
    let saveIssued = false
    try {
      const { error: upErr } = await supabase.storage.from(BUCKET).upload(key, file, { contentType: file.type || undefined, upsert: false })
      if (upErr) { toast.error(failedText('Upload')); return }
      saveIssued = true
      const res = await uploadLicenseScan({
        employeeId, filePath: key, fileName: file.name, fileSize: file.size, mimeType: file.type,
        expectedLicenseGeneration: licenseGeneration, expectedLicenseExpiry: licenseExpiry,
      })
      noteServerReached() // both branches below refresh
      if (!res.ok) {
        if (!res.uncertain) await supabase.storage.from(BUCKET).remove([key]).catch(() => {})
        toast.error(res.error)
        await safeRefresh() // busy stays set until the probe decides
        return
      }
      toast.success('Licence scan saved.')
      await safeRefresh() // busy stays set until the probe decides
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'doc201:upload-license-scan')
      // Once the save was issued the row MAY point at the object: keep it.
      toast.error(actionFailureText(e, saveIssued ? maybeDoneText('Upload', 'uploaded') : failedText('Upload')))
      if (!isSignedOutRejection(e)) await safeRefresh() // busy stays set until the probe decides
    } finally {
      setBusy(false)
      if (input.current) input.current.value = ''
    }
  }

  return (
    <>
      <input ref={input} type="file" accept={DOCUMENT_FILE_ACCEPT} className="sr-only" tabIndex={-1} aria-hidden="true" data-testid="lesc-file-input"
        onChange={(e) => void onPick(e.target.files?.[0])} />
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => input.current?.click()}>
        {busy ? 'Uploading…' : hasScan ? 'Replace licence scan' : 'Upload licence scan'}
      </Button>
    </>
  )
}
