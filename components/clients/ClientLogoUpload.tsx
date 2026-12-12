// components/clients/ClientLogoUpload.tsx
//
// Upload/replace/remove control for a client's brand logo. Used on the Logo
// Manager grid and the client edit form. Uploads browser-direct to the public
// client-logos bucket (XHR, progress %), then records the URL via server
// action. Deliberately does NOT compressImage(): that converts to JPEG and
// kills PNG/WebP alpha. PNG/JPG/WebP ≤ 2 MB only (bucket enforces the same).

'use client'

import { useRef, useState, useEffect, useCallback, useTransition } from 'react'
import { toast } from 'sonner'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import ClientLogo from '@/components/clients/ClientLogo'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { uploadWithProgress } from '@/lib/storage/upload-photo-xhr'
import { LOGO_ACCEPT, LOGO_MAX_BYTES, logoExtFor, logoObjectPath, logoPathFromPublicUrl } from '@/lib/clients/logo'
import { setClientLogo, removeClientLogo } from '@/app/dashboard/admin/clients/companies/logos/actions'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type Props = {
  clientId: string
  name: string
  logoUrl: string | null
  size?: number              // tile px; default 96
  onChanged?: (logoUrl: string | null) => void
}

export default function ClientLogoUpload({ clientId, name, logoUrl, size = 96, onChanged }: Props) {
  const safeRefresh = useSafeRefresh()
  const [currentUrl, setCurrentUrl] = useState<string | null>(logoUrl)
  // Follow the server (R2): a refresh after a rejected / uncertain remove delivers the true logo as a new
  // prop, and state seeded once from props would keep showing the stale one. Precedent: ManagedCombobox.tsx:116.
  useEffect(() => { setCurrentUrl(logoUrl) }, [logoUrl])
  const [progress, setProgress] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [dragActive, setDragActive] = useState(false)
  const [canRetrySave, setCanRetrySave] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const pendingPathRef = useRef<string | null>(null)
  const busy = progress !== null // upload progress only
  // Removal has its own flag + transition: `busy` never covers it. `locked` gates every control.
  const [removeOpen, setRemoveOpen] = useState(false)
  const [removing, startRemove] = useTransition()
  // "Retry save" in flight: Remove / Replace stay disabled meanwhile (a removal that overlaps the retry could delete the object the retry is recording).
  const [retrying, setRetrying] = useState(false)
  const locked = busy || removing || retrying

  // Drop a pending "Retry save" (and the save failure sentence that goes with it). Retrying records a public URL without checking the object exists, so
  // it must not outlive the object: a removal that succeeded or may have landed deletes it, and a refreshed logoUrl that already points at it means the save landed.
  const dropPendingSave = useCallback(() => {
    pendingPathRef.current = null
    setCanRetrySave(false)
  }, [])
  useEffect(() => {
    const pending = pendingPathRef.current
    if (pending && logoUrl && logoPathFromPublicUrl(logoUrl) === pending) {
      dropPendingSave()
      setError(null)
    }
  }, [logoUrl, dropPendingSave])

  // The setClientLogo call itself rejected (network drop, deploy): the file is already uploaded and the logo row may have been written with only
  // the response lost. Keep the uploaded path so "Retry save" is offered, show the fixed sentence (never the caught text) and repaint once.
  const saveRejected = useCallback((e: unknown, path: string) => {
    addBreadcrumbLazy('action.rejected', 'clients:set-logo')
    pendingPathRef.current = path
    setCanRetrySave(true)
    setError(actionFailureText(e, maybeDoneText('Save', 'saved')))
    if (!isSignedOutRejection(e)) void safeRefresh()
  }, [safeRefresh])

  async function handleFile(file: File | undefined) {
    if (!file || locked) return
    setError(null)
    pendingPathRef.current = null
    setCanRetrySave(false)
    const ext = logoExtFor(file.type)
    if (!ext) { setError('Use a PNG, JPG, or WebP image.'); return }
    if (file.size > LOGO_MAX_BYTES) { setError('Image too large — keep it under 2 MB.'); return }
    setProgress(0)
    const path = logoObjectPath(clientId, ext, Date.now())
    const up = await uploadWithProgress(file, { bucket: 'client-logos', path, onProgress: setProgress })
    if (!up.ok) { setProgress(null); setError(up.error); return }
    let res: Awaited<ReturnType<typeof setClientLogo>>
    try {
      res = await setClientLogo(clientId, path)
    } catch (e) {
      setProgress(null) // never leave the control locked behind a rejection
      if (isNextRedirect(e)) return // navigating away — no message
      saveRejected(e, path)
      return
    }
    // The server answered: an ok revalidates the logo surfaces; a returned error revalidates nothing, so a refresh owed by an
    // earlier rejected removal (it may have landed) runs after it.
    const refreshOwed = noteServerReached()
    setProgress(null)
    if ('error' in res) {
      pendingPathRef.current = path
      setCanRetrySave(true)
      setError(res.error)
      if (refreshOwed) void safeRefresh()
      return
    }
    setCurrentUrl(res.url)
    onChanged?.(res.url)
  }

  const retrySave = useCallback(async () => {
    const path = pendingPathRef.current
    if (!path || locked) return
    setError(null)
    setRetrying(true)
    try {
      let res: Awaited<ReturnType<typeof setClientLogo>>
      try {
        res = await setClientLogo(clientId, path)
      } catch (e) {
        if (isNextRedirect(e)) return // navigating away — no message
        saveRejected(e, path)
        return
      }
      const refreshOwed = noteServerReached() // as in handleFile: an ok revalidated, a returned error owes the refresh
      if ('error' in res) { setError(res.error); if (refreshOwed) void safeRefresh(); return }
      pendingPathRef.current = null
      setCanRetrySave(false)
      setCurrentUrl(res.url)
      onChanged?.(res.url)
    } finally {
      setRetrying(false)
    }
  }, [locked, clientId, onChanged, safeRefresh, saveRejected])

  function handleRemove() {
    if (locked) return
    setRemoveOpen(true)
  }

  // The dialog is portalled out of any parent <form> (ClientsTable's edit form), and Confirm is a
  // type="button" that preventDefaults — it can never submit that form.
  function runRemove() {
    setError(null)
    startRemove(async () => {
      try {
        let res: Awaited<ReturnType<typeof removeClientLogo>>
        try {
          res = await removeClientLogo(clientId) // server revalidates the logo surfaces
        } catch (e) {
          if (isNextRedirect(e)) return // navigating away — no toast
          addBreadcrumbLazy('action.rejected', 'clients:remove-logo')
          dropPendingSave() // the removal may have deleted the object a pending save points at
          // The call itself rejected (network drop, deploy). The logo may already be gone with only the response
          // lost: repaint once (the tile follows the new prop; through the reachability probe, a bare refresh that fails
          // hard-reloads the page and drops this message), and never show the raw message. Awaited inside the transition so
          // the dialog's lock holds until the refresh is decided.
          const msg = actionFailureText(e, 'Remove failed — check your connection and try again. It may already be removed.')
          setError(msg)
          toast.error(msg)
          if (!isSignedOutRejection(e)) await safeRefresh()
          return
        }
        // The server answered: an ok revalidated the logo surfaces; a returned error revalidated nothing.
        const refreshOwed = noteServerReached()
        if ('error' in res) {
          setError(res.error)
          toast.error(res.error)
          // An uncertain failure (the update may have landed) returned before revalidateLogoSurfaces ran, so this is
          // the only repaint. A definite refusal wrote nothing: refresh only when an earlier rejected call owes one.
          if (res.uncertain) dropPendingSave()
          if (res.uncertain || refreshOwed) await safeRefresh()
          return
        }
        // Success: removeClientLogo's revalidateLogoSurfaces already re-rendered this route (pinned in the test).
        dropPendingSave()
        setCurrentUrl(null)
        onChanged?.(null)
        toast.success('Logo removed')
      } finally {
        setRemoveOpen(false)
      }
    })
  }

  return (
    <div className="flex flex-col items-start gap-1.5">
      <div
        role="button"
        tabIndex={0}
        aria-label={`Upload logo for ${name}`}
        onClick={() => { if (!locked) inputRef.current?.click() }}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || e.key === ' ') && !locked) { e.preventDefault(); inputRef.current?.click() }
        }}
        onDragOver={(e) => { e.preventDefault(); if (!locked) setDragActive(true) }}
        onDragLeave={(e) => { e.preventDefault(); setDragActive(false) }}
        onDrop={(e) => { e.preventDefault(); setDragActive(false); handleFile(e.dataTransfer.files?.[0]) }}
        className={`relative rounded-xl border-2 border-dashed p-1.5 transition-colors ${
          locked ? 'cursor-wait' : 'cursor-pointer'
        } ${dragActive ? 'border-indigo-400 bg-indigo-50' : 'border-gray-200 hover:border-gray-300 hover:bg-gray-50'}`}
      >
        <ClientLogo name={name} logoUrl={currentUrl} size={size} />
        {busy && (
          <div className="absolute inset-0 flex items-center justify-center rounded-xl bg-white/70">
            <span className="text-xs font-medium tabular-nums text-gray-700">
              {Math.round((progress ?? 0) * 100)}%
            </span>
          </div>
        )}
        <input
          ref={inputRef}
          type="file"
          accept={LOGO_ACCEPT}
          className="hidden"
          onChange={(e) => { handleFile(e.target.files?.[0] ?? undefined); e.currentTarget.value = '' }}
        />
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={locked}
          onClick={() => { if (!locked) inputRef.current?.click() }}
          className="text-xs font-medium text-blue-600 hover:text-blue-800 disabled:opacity-40"
        >
          {currentUrl ? 'Replace' : 'Upload'}
        </button>
        {currentUrl && (
          <button
            type="button"
            disabled={locked}
            onClick={handleRemove}
            className="text-xs font-medium text-red-500 hover:text-red-700 disabled:opacity-40"
          >
            Remove
          </button>
        )}
      </div>
      {(error || canRetrySave) && (
        <div className="flex items-center gap-2">
          {error && <p className="text-xs text-red-600">{error}</p>}
          {canRetrySave && (
            <button type="button" disabled={locked} onClick={retrySave} className="text-xs font-medium text-blue-600 hover:text-blue-800 underline disabled:opacity-40">
              {retrying ? 'Retrying…' : 'Retry save'}
            </button>
          )}
        </div>
      )}
      <ConfirmActionDialog
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        title={`Remove the ${name} logo?`}
        description="The colored-initials monogram will show instead."
        confirmLabel="Remove"
        pendingLabel="Removing…"
        pending={removing}
        onConfirm={runRemove}
      />
    </div>
  )
}
