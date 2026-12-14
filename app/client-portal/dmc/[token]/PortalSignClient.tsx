'use client'

import { useRef, useState, useTransition } from 'react'
import { SignatureCanvas, type SignatureCanvasHandle } from '@/components/dmc/SignatureCanvas'
import { signDmc, signAllDmc } from './actions'
import ClientLogo from '@/components/clients/ClientLogo'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'

type Doc = {
  id: string
  detachmentName: string
  periodType: string
  url: string | null
}

type Props = {
  token: string
  clientName: string
  clientLogoUrl: string | null
  /** The period by its dates (same wording as the signing email); null when the sheets carry none. */
  periodLabel: string | null
  docs: Doc[]
}

function periodTypeLabel(pt: string): string {
  if (pt === 'billing') return 'Billing'
  if (pt === 'payroll') return 'Payroll'
  if (pt === 'beyond_12h') return 'Beyond 12h'
  return pt
}

export function PortalSignClient({ token, clientName, clientLogoUrl, periodLabel, docs }: Props) {
  // The client portal is sessionless and has no Toaster: the refresh is silent (the "Signed" panel is already up; unreachable = nothing happens).
  const safeRefresh = useSafeRefresh()
  const sigRef = useRef<SignatureCanvasHandle>(null)
  const [signedByName, setSignedByName] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [globalError, setGlobalError] = useState<string | null>(null)
  const [successMessage, setSuccessMessage] = useState<string | null>(null)
  const [signingDocId, setSigningDocId] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  function validateLocal(): string | null {
    if (!sigRef.current || sigRef.current.isEmpty()) return 'Please draw your signature above.'
    if (!signedByName.trim()) return 'Please type your full name.'
    if (!confirmed) return 'Please check the confirmation box.'
    return null
  }

  function handleSignOne(docId: string) {
    const err = validateLocal()
    if (err) { setGlobalError(err); return }
    setGlobalError(null)
    setSigningDocId(docId)
    const signatureDataUrl = sigRef.current!.toDataURL() ?? ''
    startTransition(async () => {
      try {
        const result = await signDmc({
          token,
          documentId: docId,
          signatureDataUrl,
          signedByName: signedByName.trim(),
          confirmed,
        })
        if (!result.ok) {
          setGlobalError(result.error)
        } else {
          setSuccessMessage(`Document signed successfully.`)
          await safeRefresh({ startTransition, silent: true })
        }
      } catch {
        // signed-out-ok: the client portal is token-gated and sessionless (middleware public path), so no rejection can be a signed-out one
        setGlobalError('An unexpected error occurred. Please try again.')
      } finally {
        setSigningDocId(null)
      }
    })
  }

  function handleSignAll() {
    const err = validateLocal()
    if (err) { setGlobalError(err); return }
    setGlobalError(null)
    const signatureDataUrl = sigRef.current!.toDataURL() ?? ''
    startTransition(async () => {
      try {
        const result = await signAllDmc({
          token,
          signatureDataUrl,
          signedByName: signedByName.trim(),
          confirmed,
        })
        if (!result.ok) {
          setGlobalError(result.error)
        } else {
          const n = result.data.signed
          setSuccessMessage(`${n} document${n !== 1 ? 's' : ''} signed successfully.`)
          await safeRefresh({ startTransition, silent: true })
        }
      } catch {
        // signed-out-ok: the client portal is token-gated and sessionless (middleware public path), so no rejection can be a signed-out one
        setGlobalError('An unexpected error occurred. Please try again.')
      }
    })
  }

  if (successMessage) {
    return (
      <main className="mx-auto max-w-2xl p-8">
        <div className="rounded-lg border border-green-200 bg-green-50 p-6 text-center">
          <p className="text-lg font-semibold text-green-800">Signed</p>
          <p className="mt-1 text-sm text-green-700">{successMessage}</p>
          <p className="mt-3 text-xs text-zinc-500">You may close this window.</p>
        </div>
      </main>
    )
  }

  return (
    <main className="mx-auto max-w-2xl px-4 py-8 space-y-8">
      {/* Header */}
      <div>
        <p className="text-xs font-semibold uppercase tracking-widest text-zinc-400">
          Eaglewatch — DMC Signing Portal
        </p>
        {clientLogoUrl && (
          <div className="mt-3">
            <ClientLogo name={clientName} logoUrl={clientLogoUrl} size={56} />
          </div>
        )}
        <h1 className="mt-1 text-xl font-bold text-zinc-900">{clientName}</h1>
        <p className="mt-1 text-sm text-zinc-600">
          Sign your Detachment Manhour Charts{periodLabel && <> — period <span className="font-semibold">{periodLabel}</span></>}
        </p>
        <p className="mt-1 text-xs text-zinc-500">
          {docs.length} document{docs.length !== 1 ? 's' : ''} awaiting signature
        </p>
      </div>

      {/* Signature area */}
      <section className="space-y-3 rounded-lg border border-zinc-200 bg-zinc-50 p-5">
        <h2 className="text-sm font-semibold text-zinc-800">Your Signature</h2>
        <p className="text-xs text-zinc-500">
          Draw your signature in the box below using your finger or mouse.
        </p>
        <SignatureCanvas ref={sigRef} width={420} height={160} />
        <button
          type="button"
          onClick={() => sigRef.current?.clear()}
          className={`text-xs text-zinc-500 underline hover:text-zinc-700 py-1 ${TAP_ALWAYS}`}
        >
          Clear signature
        </button>

        {/* Typed name */}
        <div className="mt-3">
          <label htmlFor="signedByName" className="block text-sm font-medium text-zinc-700 mb-1">
            Your full name
          </label>
          <input
            id="signedByName"
            type="text"
            value={signedByName}
            onChange={(e) => setSignedByName(e.target.value)}
            placeholder="e.g. Juan dela Cruz"
            className={`w-full rounded-md border border-zinc-300 px-3 py-2.5 text-sm text-zinc-900 placeholder-zinc-400 focus:border-zinc-500 focus:outline-none focus:ring-1 focus:ring-zinc-500 ${TAP_ALWAYS}`}
          />
        </div>

        {/* Confirmation checkbox */}
        <label className="flex items-start gap-3 cursor-pointer mt-3">
          {/* tap-ok: native checkbox — the wrapping <label> is a multi-line
              sentence far taller than 44px and forwards the tap */}
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
            className="mt-0.5 h-5 w-5 shrink-0 rounded border-zinc-300 text-zinc-800 focus:ring-zinc-500"
          />
          <span className="text-sm text-zinc-700">
            I confirm these hours are correct and authorize this digital signature on behalf of {clientName || 'the client'}.
          </span>
        </label>
      </section>

      {/* Global error */}
      {globalError && (
        <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {globalError}
        </div>
      )}

      {/* Sign all button */}
      <button
        type="button"
        onClick={handleSignAll}
        disabled={isPending}
        className={`w-full rounded-lg bg-zinc-900 py-3.5 px-6 text-sm font-semibold text-white hover:bg-zinc-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors ${TAP_ALWAYS}`}
      >
        {isPending && signingDocId === null
          ? 'Signing all…'
          : `Sign all (${docs.length})`}
      </button>

      {/* Document list */}
      <section className="space-y-6">
        <h2 className="text-sm font-semibold text-zinc-800">Documents</h2>

        {docs.map((doc) => (
          <div
            key={doc.id}
            className="rounded-lg border border-zinc-200 overflow-hidden"
          >
            {/* Doc header */}
            <div className="flex items-center justify-between gap-4 px-4 py-3 bg-white">
              <div>
                <p className="text-sm font-semibold text-zinc-900">{doc.detachmentName}</p>
                <p className="text-xs text-zinc-500">{periodTypeLabel(doc.periodType)}</p>
              </div>
              <button
                type="button"
                onClick={() => handleSignOne(doc.id)}
                disabled={isPending}
                className={`shrink-0 rounded-md border border-zinc-300 bg-white px-4 py-2 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors ${TAP_ALWAYS}`}
              >
                {isPending && signingDocId === doc.id ? 'Signing…' : 'Sign this'}
              </button>
            </div>

            {/* PDF preview */}
            {doc.url ? (
              <iframe
                src={doc.url}
                title={`DMC preview — ${doc.detachmentName}`}
                style={{ height: 480 }}
                className="w-full border-t border-zinc-200 block"
              />
            ) : (
              <div className="flex items-center justify-center h-20 bg-zinc-50 border-t border-zinc-200">
                <p className="text-xs text-zinc-400">No preview available</p>
              </div>
            )}
          </div>
        ))}
      </section>

      {/* Repeat sign-all at bottom for long lists */}
      {docs.length > 2 && (
        <button
          type="button"
          onClick={handleSignAll}
          disabled={isPending}
          className={`w-full rounded-lg bg-zinc-900 py-3.5 px-6 text-sm font-semibold text-white hover:bg-zinc-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors ${TAP_ALWAYS}`}
        >
          {isPending && signingDocId === null
            ? 'Signing all…'
            : `Sign all (${docs.length})`}
        </button>
      )}

      <p className="text-center text-xs text-zinc-400 pb-4">
        Powered by Eaglewatch &mdash; Eaglewatch Security Services
      </p>
    </main>
  )
}
