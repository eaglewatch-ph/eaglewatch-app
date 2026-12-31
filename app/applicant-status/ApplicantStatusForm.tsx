'use client'

import { useState, useEffect, useRef, useCallback } from 'react'
import Script from 'next/script'
import {
  Inbox,
  Search,
  Star,
  CheckCircle2,
  XCircle,
  RefreshCw,
  Loader2,
  AlertCircle,
  Clock,
} from 'lucide-react'
import {
  applicantStatusLabel,
  APPLICANT_STATUS_TONE,
  type ApplicantLang,
  type ApplicantStatusTone,
} from '@/lib/website-leads/applicant-status'
import type { ApplicationStatus } from '@/lib/website-leads/transitions'
import {
  APPLICANT_DOC_TYPES,
  MAX_DOC_BYTES,
  docTypeLabel,
  maxForDocType,
} from '@/lib/website-leads/applicant-documents'
import { compressImage, DOCUMENT_SCAN_COMPRESSION } from '@/lib/compress-image'
import { isCompressibleScan } from '@/lib/employees/document-file'
import { createClient } from '@/lib/supabase/client'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

// ---------------------------------------------------------------------------
// Cloudflare Turnstile type shim
// ---------------------------------------------------------------------------
declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement | string,
        options: {
          sitekey: string
          callback: (token: string) => void
          'expired-callback': () => void
          'error-callback'?: () => void
          theme?: string
          size?: string
        },
      ) => string
      reset: (widgetId?: string) => void
    }
  }
}

// ---------------------------------------------------------------------------
// Bilingual UI copy
// ---------------------------------------------------------------------------

interface UICopy {
  heading: string
  sub: string
  mobilePlaceholder: string
  mobileLabel: string
  lastNameLabel: string
  lastNamePlaceholder: string
  submitBtn: string
  loadingBtn: string
  helpLine: string
  // Result states
  submittedOn: string
  notFoundTitle: string
  notFoundBody: string
  rateLimitedTitle: string
  rateLimitedBody: string
  verifyFailTitle: string
  verifyFailBody: string
  errorTitle: string
  errorBody: string
  checkAnother: string
}

const UI: Record<ApplicantLang, UICopy> = {
  en: {
    heading: 'Check your application status',
    sub: 'Enter the mobile number and last name you used when you applied.',
    mobilePlaceholder: 'e.g. 0917 123 4567',
    mobileLabel: 'Mobile number',
    lastNameLabel: 'Last name',
    lastNamePlaceholder: 'e.g. Santos',
    submitBtn: 'Check status',
    loadingBtn: 'Checking…',
    helpLine:
      'Make sure you enter the same mobile number and last name you used when you applied.',
    submittedOn: 'Submitted on',
    notFoundTitle: 'No application found',
    notFoundBody:
      "We couldn't find an application matching that mobile number and last name. Double-check your details and try again.",
    rateLimitedTitle: 'Too many requests',
    rateLimitedBody:
      'Please wait a minute before trying again.',
    verifyFailTitle: 'Verification failed',
    verifyFailBody:
      'We were unable to verify your request. Please refresh the page and try again.',
    errorTitle: 'Something went wrong',
    errorBody:
      'We ran into an error. Please try again in a moment.',
    checkAnother: 'Check another',
  },
  fil: {
    heading: 'Tingnan ang status ng iyong aplikasyon',
    sub: 'Ilagay ang mobile number at apelyido na ginamit mo nang mag-apply.',
    mobilePlaceholder: 'hal. 0917 123 4567',
    mobileLabel: 'Numero ng mobile',
    lastNameLabel: 'Apelyido',
    lastNamePlaceholder: 'hal. Santos',
    submitBtn: 'Tingnan ang status',
    loadingBtn: 'Hinahanap…',
    helpLine:
      'Siguraduhing ilagay ang parehong mobile number at apelyido na ginamit mo nang mag-apply.',
    submittedOn: 'Isinumite noong',
    notFoundTitle: 'Walang nahanap na aplikasyon',
    notFoundBody:
      'Hindi namin mahanap ang aplikasyong tumutugma sa iyong mobile number at apelyido. Suriin muli ang iyong mga detalye at subukang muli.',
    rateLimitedTitle: 'Masyadong maraming pagsubok',
    rateLimitedBody:
      'Mangyaring maghintay ng isang minuto bago subukang muli.',
    verifyFailTitle: 'Hindi na-verify ang kahilingan',
    verifyFailBody:
      'Hindi namin ma-verify ang iyong kahilingan. Mangyaring i-refresh ang pahina at subukang muli.',
    errorTitle: 'May naganap na error',
    errorBody:
      'Nakaranas kami ng problema. Subukang muli pagkatapos ng ilang sandali.',
    checkAnother: 'Maghanap ng iba pa',
  },
}

// ---------------------------------------------------------------------------
// Status tone → icon + color
// ---------------------------------------------------------------------------

type ToneStyle = {
  Icon: React.ComponentType<{ className?: string }>
  bgClass: string
  iconClass: string
  labelClass: string
  borderClass: string
}

const TONE_STYLES: Record<ApplicantStatusTone, ToneStyle> = {
  received: {
    Icon: Inbox,
    bgClass: 'bg-slate-50',
    iconClass: 'text-slate-500',
    labelClass: 'text-slate-700',
    borderClass: 'border-slate-200',
  },
  review: {
    Icon: Search,
    bgClass: 'bg-blue-50',
    iconClass: 'text-blue-500',
    labelClass: 'text-blue-800',
    borderClass: 'border-blue-200',
  },
  shortlisted: {
    Icon: Star,
    bgClass: 'bg-amber-50',
    iconClass: 'text-amber-500',
    labelClass: 'text-amber-800',
    borderClass: 'border-amber-200',
  },
  selected: {
    Icon: CheckCircle2,
    bgClass: 'bg-green-50',
    iconClass: 'text-green-500',
    labelClass: 'text-green-800',
    borderClass: 'border-green-200',
  },
  closed: {
    Icon: XCircle,
    bgClass: 'bg-gray-50',
    iconClass: 'text-gray-400',
    labelClass: 'text-gray-600',
    borderClass: 'border-gray-200',
  },
}

// ---------------------------------------------------------------------------
// Result state (discriminated union, stored in component)
// ---------------------------------------------------------------------------

type ResultState =
  | {
      kind: 'found'
      statusKey: ApplicationStatus
      submittedAt: string
      offerAccepted: boolean
      documentCount: number
      documentCounts: Record<string, number>
    }
  | { kind: 'notfound' }
  | { kind: 'rate_limited'; retryAfter?: number }
  | { kind: 'verify' }
  | { kind: 'error' }

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface Props {
  turnstileSiteKey: string | null
}

export default function ApplicantStatusForm({ turnstileSiteKey }: Props) {
  const [lang, setLang] = useState<ApplicantLang>('en')
  const [mobile, setMobile] = useState('')
  const [lastName, setLastName] = useState('')
  const [loading, setLoading] = useState(false)
  const [result, setResult] = useState<ResultState | null>(null)

  // Turnstile widget tracking
  const turnstileRef = useRef<HTMLDivElement>(null)
  const widgetIdRef = useRef<string | null>(null)

  // Token-refill mechanism — each protected action gets a fresh single-use token.
  // When turnstileSiteKey is null, consumeToken() resolves null. The server then skips the
  // check outside production; in production it rejects the request as verification_failed.
  const tokenRef = useRef<string | null>(null)
  const tokenWaiters = useRef<((t: string) => void)[]>([])

  const copy = UI[lang]

  // ------------------------------------------------------------------
  // Token-refill helpers
  // ------------------------------------------------------------------

  function resetWidget() {
    if (widgetIdRef.current != null && window.turnstile) {
      try { window.turnstile.reset(widgetIdRef.current) } catch {}
    }
  }

  /** Resolve a fresh, single-use token; null when Turnstile is not configured. */
  function consumeToken(): Promise<string | null> {
    if (!turnstileSiteKey) return Promise.resolve(null)
    if (tokenRef.current) {
      const t = tokenRef.current
      tokenRef.current = null
      resetWidget() // pre-fetch the next token
      return Promise.resolve(t)
    }
    return new Promise<string | null>((resolve) => {
      tokenWaiters.current.push(resolve as (t: string) => void)
      resetWidget()
    })
  }

  // ------------------------------------------------------------------
  // Submit (lookup)
  // ------------------------------------------------------------------

  // canSubmit: need a pending token in tokenRef OR no site key (degraded)
  const [hasPendingToken, setHasPendingToken] = useState(false)

  // tokenRef is a ref (not reactive), so `hasPendingToken` mirrors "a token is
  // banked and ready" to drive the submit button's enabled state.

  const canSubmit =
    mobile.trim().length > 0 &&
    lastName.trim().length > 0 &&
    !loading &&
    // Treat any falsy site key (null OR empty string) as "Turnstile not configured",
    // consistent with consumeToken() and the render guard — otherwise a blank
    // NEXT_PUBLIC_TURNSTILE_SITE_KEY would lock the button forever.
    (!turnstileSiteKey || hasPendingToken)

  // Single Turnstile render path. The callback either hands the fresh token to a
  // waiting action (token-refill queue) or banks it and flips hasPendingToken.
  const renderTurnstileWithState = useCallback(() => {
    if (
      !turnstileSiteKey ||
      !turnstileRef.current ||
      !window.turnstile ||
      widgetIdRef.current !== null
    ) return

    widgetIdRef.current = window.turnstile.render(turnstileRef.current, {
      sitekey: turnstileSiteKey,
      callback: (t: string) => {
        const waiter = tokenWaiters.current.shift()
        if (waiter) {
          waiter(t)
        } else {
          tokenRef.current = t
          setHasPendingToken(true)
        }
      },
      'expired-callback': () => {
        tokenRef.current = null
        setHasPendingToken(false)
      },
      theme: 'light',
    })
  }, [turnstileSiteKey])

  useEffect(() => {
    if (!turnstileSiteKey) return
    if (window.turnstile) renderTurnstileWithState()
  }, [turnstileSiteKey, renderTurnstileWithState])

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!canSubmit) return

    setLoading(true)
    setResult(null)

    try {
      const turnstileToken = await consumeToken()
      setHasPendingToken(false)

      const res = await fetch('/api/public/applicant-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mobile: mobile.trim(),
          lastName: lastName.trim(),
          lang,
          turnstileToken,
        }),
      })

      const body = await res.json()

      if (res.status === 403) {
        setResult({ kind: 'verify' })
      } else if (res.status === 429) {
        setResult({ kind: 'rate_limited', retryAfter: body.retryAfter })
      } else if (res.status === 503) {
        setResult({ kind: 'error' })
      } else if (res.ok && body.found === true) {
        setResult({
          kind: 'found',
          statusKey: body.statusKey as ApplicationStatus,
          submittedAt: body.submittedAt,
          offerAccepted: body.offerAccepted === true,
          documentCount: typeof body.documentCount === 'number' ? body.documentCount : 0,
          documentCounts:
            body.documentCounts && typeof body.documentCounts === 'object'
              ? (body.documentCounts as Record<string, number>)
              : {},
        })
      } else if (res.ok && body.found === false) {
        setResult({ kind: 'notfound' })
      } else {
        setResult({ kind: 'error' })
      }
    } catch {
      setResult({ kind: 'error' })
    } finally {
      setLoading(false)
    }
  }

  // ------------------------------------------------------------------
  // Reset / check another
  // ------------------------------------------------------------------

  function handleReset() {
    setResult(null)
    setMobile('')
    setLastName('')
    tokenRef.current = null
    setHasPendingToken(false)
    // Reset the widget so a fresh token is minted
    resetWidget()
    // Clear per-slot upload state
    setUploadedByType({})
    setUploadingType(null)
    setSlotError({})
  }

  // ------------------------------------------------------------------
  // Format submitted date
  // ------------------------------------------------------------------

  function formatSubmittedAt(iso: string) {
    return new Date(iso).toLocaleDateString(
      lang === 'fil' ? 'fil-PH' : 'en-PH',
      { timeZone: 'Asia/Manila', year: 'numeric', month: 'long', day: 'numeric' },
    )
  }

  // ------------------------------------------------------------------
  // Compute current status label (for found result only)
  // ------------------------------------------------------------------

  const foundResult = result?.kind === 'found' ? result : null
  const currentLabel =
    foundResult
      ? applicantStatusLabel(foundResult.statusKey, lang)
      : null

  // ------------------------------------------------------------------
  // Accept-offer state + handler
  // ------------------------------------------------------------------

  const [accepting, setAccepting] = useState(false)
  const [acceptError, setAcceptError] = useState<string | null>(null)

  async function handleAcceptOffer() {
    setAccepting(true)
    setAcceptError(null)
    try {
      const turnstileToken = await consumeToken()
      const res = await fetch('/api/public/applicant-status/accept-offer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mobile, lastName, turnstileToken }),
      })
      const data = await res.json()
      if (data.ok) {
        setResult((r) =>
          r && r.kind === 'found' ? { ...r, offerAccepted: true } : r,
        )
      } else {
        setAcceptError(
          lang === 'fil'
            ? 'Hindi matanggap ngayon. Subukan muli.'
            : 'Could not accept right now. Please try again.',
        )
      }
    } catch {
      setAcceptError(
        // signed-out-ok: a fetch to the public applicant route, which never reads a session
        lang === 'fil' ? 'May naganap na error.' : 'Something went wrong.',
      )
    } finally {
      setAccepting(false)
    }
  }

  // ------------------------------------------------------------------
  // Per-slot upload state + handler
  // ------------------------------------------------------------------

  // uploadedByType: names uploaded THIS session, keyed by doc type
  const [uploadedByType, setUploadedByType] = useState<Record<string, string[]>>({})
  // uploadingType: which slot is currently uploading (null = none)
  const [uploadingType, setUploadingType] = useState<string | null>(null)
  // preparingType: which slot is compressing a photo (null = none). Separate
  // from uploadingType because compression happens BEFORE the sign call — the
  // signed URL is minted against the compressed file's size/type.
  const [preparingType, setPreparingType] = useState<string | null>(null)
  // slotError: per-slot error message
  const [slotError, setSlotError] = useState<Record<string, string>>({})

  // File input refs so we can reset them after a pick
  const fileInputRefs = useRef<Record<string, HTMLInputElement | null>>({})

  function uploadErrMsg(code: string): string {
    const fil = lang === 'fil'
    switch (code) {
      case 'too_large':
        return fil ? 'Masyadong malaki (max 5MB).' : 'File too large (max 5MB).'
      case 'unsupported_type':
        return fil ? 'Hindi suportadong uri ng file.' : 'Unsupported file type.'
      case 'too_many':
        return fil ? 'Naabot na ang limitasyon.' : 'Limit reached for this slot.'
      case 'rate_limited':
        return fil
          ? 'Masyadong mabilis. Subukan muli mamaya.'
          : 'Too fast — please try again shortly.'
      case 'invalid_type':
      default:
        return fil ? 'Hindi ma-upload ngayon.' : 'Could not upload right now.'
    }
  }

  async function handleSlotUpload(type: string, picked: File) {
    if (!result || result.kind !== 'found') return

    const max = maxForDocType(type as Parameters<typeof maxForDocType>[0])
    const dbCount = result.documentCounts[type] ?? 0
    const sessionCount = uploadedByType[type]?.length ?? 0
    const effectiveCount = dbCount + sessionCount

    // Client pre-checks
    if (effectiveCount >= max) {
      setSlotError((prev) => ({
        ...prev,
        [type]: uploadErrMsg('too_many'),
      }))
      return
    }

    const clearSlotError = () => setSlotError((prev) => {
      const next = { ...prev }
      delete next[type]
      return next
    })

    // Compress BEFORE the size check and before signing. This is an applicant
    // on a phone, and a modern phone camera produces 4–8 MB per shot — i.e.
    // the honest answer to "why won't my NBI clearance upload" was almost
    // always that the raw photo was over the 5 MB cap, with nothing the
    // applicant could do about it from the browser. The document profile keeps
    // fine print readable (~2048px) and lands around 1 MB. HEIC (the iOS
    // Camera default) is converted to JPEG on the way through, which also
    // makes the scan viewable for the admin reviewing it later.
    let file = picked
    if (isCompressibleScan(picked)) {
      setPreparingType(type)
      clearSlotError()
      try {
        file = await compressImage(picked, DOCUMENT_SCAN_COMPRESSION)
      } catch {
        setPreparingType(null)
        setSlotError((prev) => ({
          ...prev,
          [type]: lang === 'fil'
            ? 'Hindi ma-proseso ang larawan. Subukan ulit bilang JPEG.'
            : 'Could not process this photo. Try retaking it as JPEG.',
        }))
        return
      }
      setPreparingType(null)
    }

    // Only reachable now for an oversized PDF or an image the browser couldn't
    // decode — a real photo always compresses under the cap.
    if (file.size > MAX_DOC_BYTES) {
      setSlotError((prev) => ({
        ...prev,
        [type]: uploadErrMsg('too_large'),
      }))
      return
    }

    setUploadingType(type)
    clearSlotError()

    try {
      // 1) Sign
      const signToken = await consumeToken()
      const signRes = await fetch('/api/public/applicant-status/documents/sign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mobile,
          lastName,
          turnstileToken: signToken,
          type,
          name: file.name,
          contentType: file.type,
          size: file.size,
        }),
      })
      const sign = await signRes.json()
      if (!sign.ok) {
        setSlotError((prev) => ({ ...prev, [type]: uploadErrMsg(sign.error) }))
        return
      }

      // 2) PUT via signed URL — browser anon client (NOT the admin/service-role client)
      const supabase = createClient()
      const { error: putErr } = await supabase.storage
        .from('applicant-documents')
        .uploadToSignedUrl(sign.path, sign.token, file, {
          contentType: file.type || undefined,
        } as Parameters<typeof supabase.storage.from>['0'] extends never ? never : any)
      if (putErr) {
        setSlotError((prev) => ({
          ...prev,
          [type]: lang === 'fil' ? 'Bigo ang pag-upload.' : 'Upload failed.',
        }))
        return
      }

      // 3) Record
      const recToken = await consumeToken()
      const recRes = await fetch('/api/public/applicant-status/documents/record', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mobile,
          lastName,
          turnstileToken: recToken,
          type,
          path: sign.path,
          name: file.name,
        }),
      })
      const rec = await recRes.json()
      if (!rec.ok) {
        setSlotError((prev) => ({ ...prev, [type]: uploadErrMsg(rec.error) }))
        return
      }

      // Success — append to session names
      setUploadedByType((prev) => ({
        ...prev,
        [type]: [...(prev[type] ?? []), file.name],
      }))
    } catch {
      setSlotError((prev) => ({
        ...prev,
        [type]: lang === 'fil' ? 'May naganap na error.' : 'Something went wrong.',
      }))
    } finally {
      setUploadingType(null)
      // Reset the file input so the same file can be re-picked
      const inp = fileInputRefs.current[type]
      if (inp) inp.value = ''
    }
  }

  // ------------------------------------------------------------------
  // Render
  // ------------------------------------------------------------------

  return (
    <>
      {/* Turnstile script — only loaded when we have a site key */}
      {turnstileSiteKey && (
        <Script
          src="https://challenges.cloudflare.com/turnstile/v0/api.js"
          strategy="afterInteractive"
          onLoad={renderTurnstileWithState}
        />
      )}

      <div className="space-y-6">
        {/* ── Language toggle ── */}
        <div className="flex items-center justify-center">
          <div className="inline-flex rounded-full border border-gray-200 bg-gray-100 p-0.5 gap-0.5">
            {(['en', 'fil'] as ApplicantLang[]).map((l) => (
              <button
                key={l}
                type="button"
                onClick={() => setLang(l)}
                className={[
                  'rounded-full px-4 py-1.5 text-xs font-semibold transition-all duration-150',
                  lang === l
                    ? 'bg-white text-gray-900 shadow-sm ring-1 ring-gray-200'
                    : 'text-gray-500 hover:text-gray-700',
                  TAP_ALWAYS,
                ].join(' ')}
              >
                {l === 'en' ? 'English' : 'Filipino'}
              </button>
            ))}
          </div>
        </div>

        {/* ── Page copy ── */}
        <div className="text-center">
          <h2 className="text-base font-semibold text-gray-900 leading-snug">
            {copy.heading}
          </h2>
          <p className="mt-1 text-sm text-gray-500">{copy.sub}</p>
        </div>

        {/* ── Result (shown above form when found, instead of form for errors) ── */}
        {result !== null && (
          <div className="space-y-4" aria-live="polite" aria-atomic="true">
            {result.kind === 'found' && currentLabel && (() => {
              const tone = APPLICANT_STATUS_TONE[result.statusKey]
              const ts = TONE_STYLES[tone]
              const { Icon } = ts
              return (
                <div
                  className={[
                    'rounded-xl border px-5 py-5 space-y-3',
                    ts.bgClass,
                    ts.borderClass,
                  ].join(' ')}
                >
                  {/* Status pill + icon */}
                  <div className="flex items-start gap-3">
                    <span
                      className={[
                        'mt-0.5 flex-shrink-0 flex h-9 w-9 items-center justify-center rounded-full',
                        ts.bgClass.replace('50', '100'),
                        ts.borderClass,
                        'border',
                      ].join(' ')}
                    >
                      <Icon className={['h-5 w-5', ts.iconClass].join(' ')} />
                    </span>
                    <div className="min-w-0">
                      <p className={['font-semibold text-sm leading-snug', ts.labelClass].join(' ')}>
                        {currentLabel.status}
                      </p>
                      <p className="mt-1 text-sm text-gray-600 leading-relaxed">
                        {currentLabel.nextStep}
                      </p>
                    </div>
                  </div>

                  {/* Submitted date */}
                  <div className="flex items-center gap-1.5 pt-1 border-t border-current/10">
                    <Clock className="h-3.5 w-3.5 text-gray-400 flex-shrink-0" />
                    <p className="text-xs text-gray-500">
                      {copy.submittedOn}{' '}
                      <span className="font-medium text-gray-700">
                        {formatSubmittedAt(result.submittedAt)}
                      </span>
                    </p>
                  </div>

                  {/* ── Accept-offer section (hired only) ── */}
                  {result.statusKey === 'hired' && (
                    <div className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50 p-4">
                      {result.offerAccepted ? (
                        <p className="text-sm font-medium text-emerald-800">
                          {lang === 'fil'
                            ? 'Tinanggap mo na ang alok. Salamat!'
                            : "You've accepted your offer. Thank you!"}
                        </p>
                      ) : (
                        <>
                          <p className="text-sm text-emerald-900">
                            {lang === 'fil'
                              ? 'Binabati ka namin! Tanggapin ang alok para magpatuloy.'
                              : 'Congratulations! Accept your offer to proceed.'}
                          </p>
                          <button
                            type="button"
                            disabled={accepting}
                            onClick={handleAcceptOffer}
                            className={`mt-3 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-60 ${TAP_ALWAYS}`}
                          >
                            {accepting
                              ? lang === 'fil' ? 'Sandali…' : 'Working…'
                              : lang === 'fil' ? 'Tanggapin ang alok' : 'Accept offer'}
                          </button>
                          {acceptError && (
                            <p className="mt-2 text-sm text-red-600">{acceptError}</p>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  {/* ── Document upload section (hired only) ── */}
                  {result.statusKey === 'hired' && (
                    <div className="mt-4 rounded-xl border border-slate-200 bg-white p-4 space-y-4">
                      {/* Section header */}
                      <div>
                        <p className="text-sm font-medium text-slate-800">
                          {lang === 'fil'
                            ? 'I-upload ang iyong mga dokumento (opsyonal)'
                            : 'Upload your documents (optional)'}
                        </p>
                        <p className="mt-1 text-xs text-slate-500">
                          {lang === 'fil'
                            ? 'PDF o larawan, hanggang 5MB bawat isa.'
                            : 'PDF or image, up to 5MB each.'}
                        </p>
                      </div>

                      {/* Per-slot rows */}
                      <div className="space-y-3">
                        {APPLICANT_DOC_TYPES.map((slot) => {
                          const type = slot.key
                          const max = slot.max
                          const dbCount = result.documentCounts[type] ?? 0
                          const sessionNames = uploadedByType[type] ?? []
                          const effectiveCount = dbCount + sessionNames.length
                          const label = docTypeLabel(type, lang)
                          const isUploading = uploadingType === type
                          const isPreparing = preparingType === type
                          // Any slot busy locks every slot: uploads are sequential.
                          const anyBusy = uploadingType !== null || preparingType !== null
                          const err = slotError[type]

                          if (max === 1) {
                            // ── Single-file slot ──
                            if (effectiveCount >= 1) {
                              // Already uploaded — show green confirmation
                              return (
                                <div
                                  key={type}
                                  className="flex items-center gap-2 rounded-lg bg-emerald-50 border border-emerald-100 px-3 py-2"
                                >
                                  <CheckCircle2 className="h-4 w-4 text-emerald-500 flex-shrink-0" />
                                  <span className="text-sm text-emerald-800 font-medium">
                                    {label}
                                  </span>
                                  {sessionNames[0] ? (
                                    <span className="ml-1 text-xs text-emerald-600 truncate">
                                      — {sessionNames[0]}
                                    </span>
                                  ) : (
                                    <span className="ml-1 text-xs text-emerald-600">
                                      {lang === 'fil' ? '— na-upload' : '— uploaded'}
                                    </span>
                                  )}
                                </div>
                              )
                            }

                            // Not yet uploaded — show label + file input
                            return (
                              <div key={type} className="space-y-1">
                                <div className="flex items-center justify-between gap-2">
                                  <label
                                    htmlFor={`doc-${type}`}
                                    className="text-sm font-medium text-slate-700"
                                  >
                                    {label}
                                  </label>
                                  {(isUploading || isPreparing) && (
                                    <span className="flex items-center gap-1 text-xs text-slate-500">
                                      <Loader2 className="h-3 w-3 animate-spin" />
                                      {isPreparing
                                        ? (lang === 'fil' ? 'Inihahanda ang larawan…' : 'Preparing photo…')
                                        : (lang === 'fil' ? 'Ina-upload…' : 'Uploading…')}
                                    </span>
                                  )}
                                </div>
                                <input
                                  id={`doc-${type}`}
                                  type="file"
                                  accept=".pdf,image/png,image/jpeg,image/webp,image/heic,image/heif"
                                  disabled={anyBusy}
                                  ref={(el) => { fileInputRefs.current[type] = el }}
                                  onChange={(e) => {
                                    const file = e.target.files?.[0]
                                    if (file) handleSlotUpload(type, file)
                                  }}
                                  className={`block w-full text-sm text-slate-600 file:mr-3 file:rounded-lg file:border-0 file:bg-slate-100 file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-slate-700 hover:file:bg-slate-200 disabled:opacity-50 disabled:cursor-not-allowed ${TAP_ALWAYS}`}
                                />
                                {err && (
                                  <p className="text-xs text-red-600">{err}</p>
                                )}
                              </div>
                            )
                          }

                          // ── Multi-file slot (training, max 5) ──
                          const atMax = effectiveCount >= max
                          return (
                            <div key={type} className="space-y-1.5">
                              <div className="flex items-center justify-between gap-2">
                                <label
                                  htmlFor={`doc-${type}`}
                                  className="text-sm font-medium text-slate-700"
                                >
                                  {label}
                                </label>
                                <span className="text-xs text-slate-400 tabular-nums flex-shrink-0">
                                  {effectiveCount}/{max}
                                </span>
                              </div>
                              <input
                                id={`doc-${type}`}
                                type="file"
                                accept=".pdf,image/png,image/jpeg,image/webp,image/heic,image/heif"
                                disabled={atMax || anyBusy}
                                ref={(el) => { fileInputRefs.current[type] = el }}
                                onChange={(e) => {
                                  const file = e.target.files?.[0]
                                  if (file) handleSlotUpload(type, file)
                                }}
                                className={`block w-full text-sm text-slate-600 file:mr-3 file:rounded-lg file:border-0 file:bg-slate-100 file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-slate-700 hover:file:bg-slate-200 disabled:opacity-50 disabled:cursor-not-allowed ${TAP_ALWAYS}`}
                              />
                              {(isUploading || isPreparing) && (
                                <p className="flex items-center gap-1.5 text-xs text-slate-500">
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                  {isPreparing
                                    ? (lang === 'fil' ? 'Inihahanda ang larawan…' : 'Preparing photo…')
                                    : (lang === 'fil' ? 'Ina-upload…' : 'Uploading…')}
                                </p>
                              )}
                              {sessionNames.length > 0 && (
                                <ul className="space-y-1">
                                  {sessionNames.map((n, i) => (
                                    <li key={i} className="flex items-center gap-2 text-xs text-slate-700">
                                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 flex-shrink-0" />
                                      <span className="truncate">{n}</span>
                                    </li>
                                  ))}
                                </ul>
                              )}
                              {err && (
                                <p className="text-xs text-red-600">{err}</p>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )
            })()}

            {result.kind === 'notfound' && (
              <InlineMessage
                icon={<AlertCircle className="h-5 w-5 text-gray-400" />}
                title={copy.notFoundTitle}
                body={copy.notFoundBody}
              />
            )}

            {result.kind === 'rate_limited' && (
              <InlineMessage
                icon={<Clock className="h-5 w-5 text-orange-400" />}
                title={copy.rateLimitedTitle}
                body={copy.rateLimitedBody}
              />
            )}

            {result.kind === 'verify' && (
              <InlineMessage
                icon={<AlertCircle className="h-5 w-5 text-red-400" />}
                title={copy.verifyFailTitle}
                body={copy.verifyFailBody}
              />
            )}

            {result.kind === 'error' && (
              <InlineMessage
                icon={<AlertCircle className="h-5 w-5 text-red-400" />}
                title={copy.errorTitle}
                body={copy.errorBody}
              />
            )}

            {/* Check another */}
            <button
              type="button"
              onClick={handleReset}
              className={`flex w-full items-center justify-center gap-2 rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-sm font-medium text-gray-600 shadow-sm hover:bg-gray-50 hover:text-gray-800 transition-colors ${TAP_ALWAYS}`}
            >
              <RefreshCw className="h-4 w-4" />
              {copy.checkAnother}
            </button>
          </div>
        )}

        {/* ── Form (hidden once a result is shown) ── */}
        {result === null && (
          <form onSubmit={handleSubmit} noValidate className="space-y-4">
            {/* Mobile number */}
            <div>
              <label
                htmlFor="as-mobile"
                className="block text-sm font-medium text-gray-700 mb-1.5"
              >
                {copy.mobileLabel}
              </label>
              <input
                id="as-mobile"
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                placeholder={copy.mobilePlaceholder}
                value={mobile}
                onChange={(e) => setMobile(e.target.value)}
                className={`w-full rounded-xl border border-gray-200 bg-white px-4 py-3 text-sm text-gray-900 placeholder:text-gray-400 shadow-sm outline-none ring-0 transition focus:border-amber-400 focus:ring-2 focus:ring-amber-100 disabled:bg-gray-50 disabled:text-gray-400 ${TAP_ALWAYS}`}
                disabled={loading}
              />
            </div>

            {/* Last name */}
            <div>
              <label
                htmlFor="as-lastname"
                className="block text-sm font-medium text-gray-700 mb-1.5"
              >
                {copy.lastNameLabel}
              </label>
              <input
                id="as-lastname"
                type="text"
                autoComplete="family-name"
                placeholder={copy.lastNamePlaceholder}
                value={lastName}
                onChange={(e) => setLastName(e.target.value)}
                className={`w-full rounded-xl border border-gray-200 bg-white px-4 py-3 text-sm text-gray-900 placeholder:text-gray-400 shadow-sm outline-none ring-0 transition focus:border-amber-400 focus:ring-2 focus:ring-amber-100 disabled:bg-gray-50 disabled:text-gray-400 ${TAP_ALWAYS}`}
                disabled={loading}
              />
            </div>

            {/* Turnstile widget */}
            {turnstileSiteKey && (
              <div className="flex justify-center">
                <div ref={turnstileRef} />
              </div>
            )}

            {/* Submit */}
            <button
              type="submit"
              disabled={!canSubmit}
              className={[
                'flex w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold transition-all',
                canSubmit
                  ? 'bg-gray-900 text-white shadow-sm hover:bg-gray-700 active:scale-[0.98]'
                  : 'bg-gray-100 text-gray-400 cursor-not-allowed',
                TAP_ALWAYS,
              ].join(' ')}
            >
              {loading ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {copy.loadingBtn}
                </>
              ) : (
                copy.submitBtn
              )}
            </button>

            {/* Help line */}
            <p className="text-xs text-gray-400 text-center leading-relaxed">
              {copy.helpLine}
            </p>
          </form>
        )}
      </div>
    </>
  )
}

// ---------------------------------------------------------------------------
// InlineMessage helper
// ---------------------------------------------------------------------------

function InlineMessage({
  icon,
  title,
  body,
}: {
  icon: React.ReactNode
  title: string
  body: string
}) {
  return (
    <div className="flex items-start gap-3 rounded-xl border border-gray-100 bg-gray-50 px-4 py-4">
      <span className="mt-0.5 flex-shrink-0">{icon}</span>
      <div>
        <p className="text-sm font-semibold text-gray-800">{title}</p>
        <p className="mt-0.5 text-sm text-gray-500 leading-relaxed">{body}</p>
      </div>
    </div>
  )
}
