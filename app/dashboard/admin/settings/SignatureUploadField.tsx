'use client'

import { useId, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import type { SignatureSlot } from '@/lib/signatures/slots'
import {
  SIGNATURE_UPLOAD_ACCEPT,
  SIGNATURE_UPLOAD_MAX_BYTES,
  isSignatureUploadType,
} from '@/lib/signatures/upload'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { removeSignature, uploadSignature } from './signature-actions'

/** What the settings page resolved on the server for one signature slot. */
export type SignatureFieldValue = {
  /** The stored setting value (`sig:<path>`, a legacy `/ddo/…` path, or '' for none). */
  ref: string
  /** The image as a data URL, or null when there is none / it could not be loaded. */
  previewDataUrl: string | null
  /** The stored ref is an old bundled-image path, now served from private storage. */
  isLegacy: boolean
}

export type SignatureFieldMap = Record<SignatureSlot, SignatureFieldValue>

/**
 * One officer-signature slot on the Settings page: the current image (resolved on the
 * server — the browser never reads the private bucket), a file picker + Upload, and a
 * confirmed Remove. It lives INSIDE the big settings <form>, so it must not submit it:
 * every button is type="button" and the file input has no `name` (the picked file goes
 * to the upload action through its own FormData, never with "Save Settings").
 */
export default function SignatureUploadField({
  slot, label, value,
}: {
  slot: SignatureSlot
  label: string
  value: SignatureFieldValue
}) {
  const safeRefresh = useSafeRefresh()
  const inputId = useId()
  const hintId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [pending, start] = useTransition()

  const hasRef = value.ref.trim() !== ''

  function clearPicker() {
    setFile(null)
    if (inputRef.current) inputRef.current.value = ''
  }

  function onPick(e: React.ChangeEvent<HTMLInputElement>) {
    const picked = e.target.files?.[0] ?? null
    setError(null)
    // The server checks all of this again (and the real bytes); this is only the quick refusal.
    if (picked && !isSignatureUploadType(picked.type)) {
      clearPicker()
      setError('The signature must be a PNG, JPEG or WebP image.')
      return
    }
    if (picked && picked.size > SIGNATURE_UPLOAD_MAX_BYTES) {
      clearPicker()
      setError('The signature image must be 2 MB or smaller.')
      return
    }
    setFile(picked)
  }

  // A server action REJECTS when a deploy has invalidated its id or the network drops;
  // the caught text never reaches the screen (Rule S) — a fixed line, a breadcrumb, one probed repaint (h34). This field sits inside the big
  // settings form, so an unreachable server gets the "your changes are still here" wording. Awaited inside the transition that locks the buttons.
  async function failed(e: unknown, verb: string, action: string) {
    addBreadcrumbLazy('action.rejected', `settings:${action}`)
    const message = actionFailureText(e, `${verb} failed — check your connection and try again.`)
    setError(message)
    toast.error(message)
    if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
  }

  function upload() {
    if (!file) return
    const fd = new FormData()
    fd.set('slot', slot)
    fd.set('file', file)
    setError(null)
    start(async () => {
      try {
        const res = await uploadSignature(fd)
        // The action returned: the server answered, so a connection-lost toast / armed retry is stale (h34). An ok revalidates the settings page;
        // a returned error revalidated nothing, so an owed recovery refresh runs now.
        const owed = noteServerReached()
        if (res.error) {
          setError(res.error)
          toast.error(res.error)
          if (owed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
          return
        }
        clearPicker()
        toast.success(`${label} uploaded.`)
      } catch (e) {
        if (isNextRedirect(e)) return
        await failed(e, 'Upload', 'uploadSignature')
      }
    })
  }

  function remove() {
    const fd = new FormData()
    fd.set('slot', slot)
    setError(null)
    start(async () => {
      try {
        const res = await removeSignature(fd)
        const owed = noteServerReached() // as in upload(): an ok revalidated, a returned error did not
        setConfirmOpen(false)
        if (res.error) {
          setError(res.error)
          toast.error(res.error)
          if (owed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
          return
        }
        toast.success(`${label} removed.`)
      } catch (e) {
        if (isNextRedirect(e)) return
        setConfirmOpen(false)
        await failed(e, 'Remove', 'removeSignature')
      }
    })
  }

  return (
    <div>
      <label htmlFor={inputId} className="block text-sm font-medium text-gray-700 mb-1">{label}</label>

      <div className="mb-2 flex min-h-12 items-center rounded-md border border-dashed border-gray-300 bg-gray-50 px-3 py-2">
        {value.previewDataUrl ? (
          // eslint-disable-next-line @next/next/no-img-element -- a server-resolved data URL; next/image has nothing to optimise
          <img src={value.previewDataUrl} alt={`Current ${label}`} className="max-h-16 max-w-[200px] object-contain" />
        ) : hasRef ? (
          <p className="text-xs text-amber-700">A signature is set, but its image could not be loaded. Upload a new one to replace it.</p>
        ) : (
          <p className="text-xs text-gray-500">No signature uploaded</p>
        )}
      </div>

      {value.isLegacy && (
        <p className="mb-2 text-xs text-gray-600">
          <span className="mr-1 rounded-full bg-gray-200 px-2 py-0.5 font-medium text-gray-700">Legacy image</span>
          This signature used to be bundled with the app; it is now served from private storage.
          Uploading a new image replaces it.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {/* No `name`: this file must never ride along with "Save Settings". */}
        <input
          ref={inputRef}
          id={inputId}
          type="file"
          accept={SIGNATURE_UPLOAD_ACCEPT}
          onChange={onPick}
          disabled={pending}
          aria-describedby={hintId}
          className={cn(TAP_MD, 'max-w-full text-base md:text-sm file:mr-2 file:rounded-md file:border file:border-gray-300 file:bg-white file:px-2.5 file:py-1 file:text-sm disabled:opacity-50')}
        />
        <button
          type="button"
          disabled={!file || pending}
          onClick={upload}
          aria-label={`Upload ${label}`}
          className={cn(TAP_MD, 'rounded-md border border-blue-600 px-2.5 py-1 text-sm font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50')}
        >
          {pending && !confirmOpen ? 'Uploading…' : 'Upload'}
        </button>
        {hasRef && (
          <button
            type="button"
            disabled={pending}
            onClick={() => setConfirmOpen(true)}
            aria-label={`Remove ${label}`}
            className={cn(TAP_MD, 'rounded-md border border-red-300 px-2.5 py-1 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50')}
          >
            Remove
          </button>
        )}
      </div>
      <p id={hintId} className="mt-1 text-xs text-gray-500">PNG, JPEG or WebP, up to 2 MB. Uploading replaces the current image.</p>
      {error && <p role="alert" className="mt-1 text-xs text-red-600">{error}</p>}

      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`Remove ${label}?`}
        description="This clears the saved signature image. You can upload a new one at any time."
        confirmLabel="Remove"
        pendingLabel="Removing…"
        pending={pending}
        onConfirm={remove}
      />
    </div>
  )
}
