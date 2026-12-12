'use client'

// Eager photo/file uploader (spec §4.3). Drop-in replacement for a
// <PhotoInput> + submit-time upload: selection still goes through PhotoInput
// (keeps the Android camera fallback + compression UX); each picked file
// uploads immediately via useEagerUploads, shown as a tile with thumbnail,
// real % progress, retry, and remove. The finished URLs are emitted as the
// form value the server action already reads:
//   - single   → a hidden <input name={name}> carrying the one URL
//   - multiple  → a hidden <input name={name}> carrying JSON.stringify(urls)
// The consumer reads `state.pending` / `state.hasError` (via onStateChange) to
// gate Submit, and `state.urls` if it builds FormData manually.

import { useEffect, useId, useRef, useState } from 'react'
import PhotoInput from '@/components/reports/PhotoInput'
import { useGuardLang } from '@/lib/guard-lang'
import { useEagerUploads, type EagerUploads, type UploadItem } from '@/lib/storage/use-eager-uploads'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'

const VIDEO_RE = /\.(mp4|mov|m4v|webm|avi|mkv|3gp)$/i

// Localized lines for the failure codes the upload hook sets (its `error` strings stay English for other callers).
const ERROR_TEXT: Record<Exclude<NonNullable<UploadItem['errorCode']>, 'rejected'>, Record<'en' | 'tl', string>> = {
  stalled: {
    en: 'Upload stalled — it will try again by itself, or tap Retry.',
    tl: 'Natigil ang pag-upload — susubukan ulit ito nang kusa, o pindutin ang Ulitin.',
  },
  network: {
    en: 'No connection — it will try again by itself, or tap Retry.',
    tl: 'Walang koneksyon — susubukan ulit ito nang kusa, o pindutin ang Ulitin.',
  },
  session: {
    en: "Couldn't confirm your sign-in — it will try again by itself, or tap Retry. If it keeps happening, reload the page.",
    tl: 'Hindi ma-confirm ang sign-in mo — susubukan ulit ito nang kusa, o pindutin ang Ulitin. Kung paulit-ulit, i-reload ang page.',
  },
  signin: {
    en: "Couldn't confirm your sign-in — sign in again, then tap Retry.",
    tl: 'Hindi ma-confirm ang sign-in mo — mag-sign in ulit, tapos pindutin ang Ulitin.',
  },
  account: {
    en: 'This phone is now signed in to a different account. Sign in again as the account that took this photo, then tap Retry.',
    tl: 'Ibang account na ang naka-sign in sa phone na ito. Mag-sign in ulit gamit ang account na kumuha ng litratong ito, tapos pindutin ang Ulitin.',
  },
}

// Once the hook's automatic retries are used up (item.autoRetryExhausted) nothing retries by itself any more, so the
// tile must not promise it: these say to tap Retry instead.
const EXHAUSTED_TEXT: Partial<Record<Exclude<NonNullable<UploadItem['errorCode']>, 'rejected'>, Record<'en' | 'tl', string>>> = {
  stalled: {
    en: 'Upload stalled — check your signal, then tap Retry.',
    tl: 'Natigil ang pag-upload — i-check ang signal, tapos pindutin ang Ulitin.',
  },
  network: {
    en: 'No connection — check your signal, then tap Retry.',
    tl: 'Walang koneksyon — i-check ang signal, tapos pindutin ang Ulitin.',
  },
  session: {
    en: "Couldn't confirm your sign-in — tap Retry. If it keeps happening, reload the page.",
    tl: 'Hindi ma-confirm ang sign-in mo — pindutin ang Ulitin. Kung paulit-ulit, i-reload ang page.',
  },
}

interface Props {
  /** Form field name the server action reads (e.g. 'photo_url' single, 'photo_urls' multiple). */
  name: string
  bucket?: 'photos' | 'videos' | 'movement-documents'
  folder: string
  userId: string
  multiple?: boolean
  accept?: string
  capture?: 'user' | 'environment' | undefined
  draftKey?: string
  label?: string
  required?: boolean
  className?: string
  /** Forwarded to PhotoInput: renders a hidden field recording camera vs picker. */
  sourceFieldName?: string
  /** Lifts pending/hasError/hasUnsendableError/urls up so the form can gate Submit. `compressing` is PhotoInput's select-time
   *  compression (folded into `pending`, with no item yet) so a form can tell it apart from an upload in flight. */
  onStateChange?: (s: { pending: boolean; hasError: boolean; hasUnsendableError: boolean; urls: string[]; compressing?: boolean }) => void
  /** Lifts the raw UploadItem[] (incl. not-yet-uploaded `file` blobs) for the offline queue (PR3). */
  onItemsChange?: (items: import('@/lib/storage/use-eager-uploads').UploadItem[]) => void
  maxBytes?: number
  /** Space-separated id(s) of help text rendered next to the uploader; becomes the file input's aria-describedby
   *  (blank/duplicate tokens dropped, nothing set when empty). */
  describedBy?: string
  /** 'native' (default) shows the browser's own file chooser. 'button' keeps the real file input in the DOM, visually hidden
   *  but still focusable, and shows a form-style "Upload photo" button (a <label> for it) plus the chosen file name. */
  variant?: 'native' | 'button'
}

/** Merges whitespace-separated id lists into one aria-describedby value: no empty or repeated tokens; undefined when none. */
export function mergeDescribedBy(...lists: Array<string | undefined | null>): string | undefined {
  const ids = Array.from(new Set(lists.flatMap((l) => (l ?? '').split(/\s+/)).filter(Boolean)))
  return ids.length > 0 ? ids.join(' ') : undefined
}

export default function EagerUploader({
  name, bucket = 'photos', folder, userId, multiple = false,
  accept = 'image/*', capture = 'environment', draftKey, label, required, className,
  sourceFieldName, onStateChange, onItemsChange, maxBytes, describedBy, variant = 'native',
}: Props) {
  const inputId = useId()
  const isButton = variant === 'button'
  // skipCompression: PhotoInput already compresses on select — don't re-compress.
  const up: EagerUploads = useEagerUploads({ bucket, folder, userId, multiple, draftKey, maxBytes, skipCompression: true })
  const lang = useGuardLang()
  const { items, urls, pending, hasError, hasUnsendableError, addFiles, retry, remove } = up

  // PhotoInput compresses on select BEFORE the file reaches useEagerUploads, so
  // `pending` (which only tracks compress→upload inside the hook) is false
  // during that window. Track it here and fold it into the pending we report,
  // so the form disables Submit + shows a wait state while a photo is still
  // being optimized — instead of letting a mid-compress submit fail with a
  // misleading "a photo is required".
  const [compressing, setCompressing] = useState(false)
  const pendingOrCompressing = pending || compressing

  // Hold the latest onStateChange in a ref so the emit effect can depend ONLY on
  // the actual state (pending/hasError/urls), never on the callback's identity.
  // Consumers that remap the shape pass an inline arrow (new identity every
  // render); if the effect depended on `onStateChange`, that arrow would re-fire
  // the effect every render → setState → re-render → infinite loop (React #185).
  const onStateChangeRef = useRef(onStateChange)
  useEffect(() => { onStateChangeRef.current = onStateChange })
  useEffect(() => { onStateChangeRef.current?.({ pending: pendingOrCompressing, hasError, hasUnsendableError, urls, compressing }) }, [pendingOrCompressing, hasError, hasUnsendableError, urls, compressing])

  // Same ref-pattern as onStateChange: depend ONLY on `items`, never on the
  // callback identity, so an inline-arrow consumer can't trigger React #185.
  const onItemsChangeRef = useRef(onItemsChange)
  useEffect(() => { onItemsChangeRef.current = onItemsChange })
  useEffect(() => { onItemsChangeRef.current?.(items) }, [items])

  const value = multiple ? JSON.stringify(urls) : (urls[0] ?? '')

  return (
    <div className={className}>
      {label && <span className="block text-sm font-medium text-gray-700 mb-1">{label}{required && <span className="text-red-500"> *</span>}</span>}

      {/* The value the server action consumes (URLs, never the File). */}
      <input type="hidden" name={name} value={value} />

      {/* Button mode: the sr-only input is a `peer`; the row div below is its following sibling, so the focus ring is applied to the row's label via a child selector (the label itself is not a sibling). */}
      <div className={isButton ? 'flex flex-col' : 'contents'}>
      <PhotoInput
        id={isButton ? inputId : undefined}
        required={isButton ? required : undefined}
        multiple={multiple}
        accept={accept}
        capture={capture}
        sourceFieldName={sourceFieldName}
        maxBytes={maxBytes}
        aria-describedby={mergeDescribedBy(describedBy)}
        onBusyChange={setCompressing}
        onFilesSelected={(files) => addFiles(files)}
        className={isButton
          ? 'peer sr-only'
          : 'block w-full text-sm text-gray-500 file:mr-2 file:py-1.5 file:px-3 file:rounded file:border-0 file:text-sm file:font-medium file:bg-blue-50 file:text-blue-700 hover:file:bg-blue-100'}
      />
      {isButton && (
        <div className="order-first flex items-center gap-3 peer-focus-visible:[&>label]:ring-2 peer-focus-visible:[&>label]:ring-blue-500">
          <label
            htmlFor={inputId}
            className={cn(TAP_MD, 'md:h-10 inline-flex cursor-pointer items-center rounded-md border border-gray-300 bg-white px-3 py-2 text-base md:text-sm font-medium text-gray-700 hover:bg-gray-50')}
          >
            {items.length > 0 ? 'Change photo' : 'Upload photo'}
          </label>
          <span className="min-w-0 truncate text-sm text-gray-500">{items[0]?.name ?? 'No photo chosen'}</span>
        </div>
      )}
      </div>

      {items.length > 0 && (
        <ul className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-4" aria-live="polite">
          {items.map((it) => (
            <li key={it.id} className="relative rounded-lg border border-gray-200 bg-gray-50 p-1.5">
              <div className="flex h-16 items-center justify-center overflow-hidden rounded bg-white">
                {it.isImage && it.previewUrl
                  ? <img src={it.previewUrl} alt={it.name} className="h-full w-full object-cover rounded" onError={(e) => { (e.currentTarget.style.display = 'none') }} />
                  : <span className="text-2xl" aria-hidden>{VIDEO_RE.test(it.name) ? '🎬' : '📄'}</span>}
              </div>

              {it.status === 'uploading' && (
                <div className="mt-1" role="progressbar" aria-valuenow={Math.round(it.progress * 100)} aria-valuemin={0} aria-valuemax={100} aria-label={`Uploading ${it.name}`}>
                  <div className="h-1.5 w-full rounded bg-gray-200">
                    <div className="h-1.5 rounded bg-blue-600 transition-all" style={{ width: `${Math.round(it.progress * 100)}%` }} />
                  </div>
                  <span className="text-[10px] text-gray-500">{Math.round(it.progress * 100)}%</span>
                </div>
              )}
              {it.status === 'compressing' && <p className="mt-1 text-[10px] text-gray-500">{lang === 'tl' ? 'Ino-optimize…' : 'Optimizing…'}</p>}
              {it.status === 'done' && <p className="mt-1 text-[10px] font-medium text-green-700">✓ done</p>}
              {it.status === 'error' && (
                <div className="mt-1">
                  <p className="text-[10px] text-red-600">{(it.errorCode && it.errorCode !== 'rejected' ? (it.autoRetryExhausted ? EXHAUSTED_TEXT[it.errorCode]?.[lang] : undefined) ?? ERROR_TEXT[it.errorCode][lang] : it.error) ?? (lang === 'tl' ? 'Hindi na-upload' : 'Failed')}</p>
                  {/* No Retry for a refused file (too large / wrong type): the same file can never upload, so only Remove (✕) and a new pick help. */}
                  {it.errorCode !== 'rejected' && (
                    <button type="button" onClick={() => retry(it.id)} className={cn(TAP_MD, 'text-[10px] font-medium text-blue-600 underline')}>↻ {lang === 'tl' ? 'Ulitin' : 'Retry'}</button>
                  )}
                </div>
              )}

              <button
                type="button"
                onClick={() => remove(it.id)}
                aria-label={`Remove ${it.name}`}
                className={cn(TAP_ICON_MD, 'absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-gray-700 text-xs text-white shadow hover:bg-gray-900')}
              >✕</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
