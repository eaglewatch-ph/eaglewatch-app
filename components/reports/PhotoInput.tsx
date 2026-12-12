'use client'

// File-input wrapper that compresses images on selection.
//
// Vercel's serverless platform rejects request bodies > 4.5 MB at the edge,
// regardless of the Next.js `serverActions.bodySizeLimit` setting. Phone
// cameras routinely produce 6–12 MB JPEGs which would surface to the user
// as a generic "An unexpected response was received from the server" error.
// Wrapping every photo upload in this component guarantees compression
// happens on the client before submit. compressImage is a no-op for
// non-image files (e.g. PDF attachments), so this is safe to use for any
// file input that *might* receive a phone photo.

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { compressImage } from '@/lib/compress-image'
import { cn } from '@/lib/utils'
import { useGuardLang, type GuardLang } from '@/lib/guard-lang'
import { TAP_MD } from '@/lib/ui/tap-target'
import { contentTypeFor } from '@/lib/storage/photo-bucket-limits'
import { VIDEOS_ALLOWED_MIME, VIDEO_BAD_TYPE_MESSAGE, isVideoOnlyAccept } from '@/lib/storage/video-bucket-limits'

// 1 MB above TARGET_BYTES leaves room for multipart overhead + form fields
// before Vercel's 4.5 MB cap.
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024

// Follows the guard's stored English/Taglish choice (set from the GPS error
// guide — lib/guard-lang). Phone/tech words stay in English either way.
const COPY: Record<GuardLang, {
  fallbackLink: string
  optimizing: string
  processFail: string
  tooLarge: (mb: string) => string
  notVideo: string
}> = {
  en: {
    fallbackLink: 'Camera not opening? Tap here to choose a photo instead.',
    optimizing: 'Optimizing photo…',
    processFail: 'This photo couldn’t be processed. Try retaking it (JPEG / lower resolution).',
    tooLarge: (mb) => `Photo is too large after compression (${mb} MB). Try retaking it at a lower resolution.`,
    notVideo: VIDEO_BAD_TYPE_MESSAGE,
  },
  tl: {
    fallbackLink: 'Hindi bumubukas ang camera? I-tap ito para pumili na lang ng photo.',
    optimizing: 'Ino-optimize ang photo…',
    processFail: 'Hindi ma-process ang photo na ito. Subukang kunan ulit (JPEG / mas mababang resolution).',
    tooLarge: (mb) => `Masyadong malaki pa rin ang photo kahit na-compress (${mb} MB). Kunan ulit sa mas mababang resolution.`,
    notVideo: 'Hindi video ang file na ito — pumili ng MP4, MOV, WebM, 3GP o M4V na video.',
  },
}

type NativeInputProps = Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  'type' | 'onChange'
>

interface PhotoInputProps extends NativeInputProps {
  /** Called after compression with the resulting file list (already in input.files). */
  onFilesSelected?: (files: File[]) => void
  /** Native onChange — fired AFTER compression so e.target.files is the compressed set. */
  onChange?: React.ChangeEventHandler<HTMLInputElement>
  /**
   * If set, renders a hidden form field of this name with value 'camera' or
   * 'picker' depending on which input the user used. Lets reviewers tell
   * gallery uploads (via the fallback) apart from real-time camera captures.
   */
  sourceFieldName?: string
  /** Override the 4 MB post-compression reject cap (e.g. videos). Default MAX_UPLOAD_BYTES. */
  maxBytes?: number
  /**
   * Fired when the on-select compression pass starts (true) and finishes
   * (false). Lets the wrapping uploader/form treat "still optimizing" as a
   * pending state — otherwise the file hasn't reached the uploader yet, the
   * form sees no photo + no pending upload, and a submit mid-compress wrongly
   * reports "a photo is required" (reported: SG Sagisi, 2026-07).
   */
  onBusyChange?: (busy: boolean) => void
}

const PhotoInput = forwardRef<HTMLInputElement, PhotoInputProps>(function PhotoInput(
  {
    accept = 'image/*',
    capture = 'environment',
    onFilesSelected,
    onChange,
    sourceFieldName,
    maxBytes = MAX_UPLOAD_BYTES,
    onBusyChange,
    className,
    ...rest
  },
  ref,
) {
  const inputRef = useRef<HTMLInputElement>(null)
  // Fallback input WITHOUT `capture`. Some Android Chrome versions silently
  // no-op a file-input click when `capture` is set and the camera permission
  // was previously denied (no UI, no error, no fallback). Exposing a second
  // input that goes through the standard system file chooser lets the user
  // recover by picking the camera (or an existing photo) themselves.
  const fallbackRef = useRef<HTMLInputElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [source, setSource] = useState<'camera' | 'picker'>('camera')
  const lang = useGuardLang()
  const t = COPY[lang]
  // Expose the underlying input so callers can imperatively reset/click it.
  useImperativeHandle(ref, () => inputRef.current as HTMLInputElement)
  // Lift the compress-in-progress state so the wrapping uploader can fold it
  // into its own "pending" flag (fires only when `busy` actually flips).
  useEffect(() => { onBusyChange?.(busy) }, [busy]) // eslint-disable-line react-hooks/exhaustive-deps

  async function handleChange(e: React.ChangeEvent<HTMLInputElement>) {
    const fromFallback = e.target === fallbackRef.current
    setSource(fromFallback ? 'picker' : 'camera')
    setError(null)
    const files = Array.from(e.target.files ?? [])
    if (files.length === 0) {
      onFilesSelected?.([])
      onChange?.(e)
      return
    }

    // A video-only picker (accept="video/*") must never turn a photo into a JPEG
    // and file it in the `videos` bucket (the OS picker can still hand one over,
    // e.g. via 'All files'): refuse anything that isn't an accepted video type.
    if (isVideoOnlyAccept(accept)) {
      const allowed = VIDEOS_ALLOWED_MIME as readonly string[]
      if (files.some((f) => !allowed.includes(contentTypeFor(f)))) {
        setError(t.notVideo)
        e.target.value = ''
        if (inputRef.current) inputRef.current.value = ''
        onFilesSelected?.([])
        return
      }
    }

    setBusy(true)
    let hadCompressFail = false
    const compressed = await Promise.all(
      files.map(async (f) => {
        try {
          return await compressImage(f)
        } catch {
          hadCompressFail = true
          return f
        }
      }),
    )
    setBusy(false)

    // Hard guard: if any file is still over the upload cap (HEIC the
    // browser couldn't decode, or a stubbornly large image), reject before
    // submit — server-side rejection surfaces only as a useless generic
    // "unexpected response" error.
    const oversized = compressed.find((c) => c.size > maxBytes)
    if (oversized) {
      setError(
        hadCompressFail
          ? t.processFail
          : t.tooLarge((oversized.size / 1024 / 1024).toFixed(1)),
      )
      if (inputRef.current) inputRef.current.value = ''
      onFilesSelected?.([])
      return
    }

    // Always copy the final compressed files into the main input — when the
    // fallback input is used, the main input is the one with `name`, so form
    // submission needs the files to live there.
    if (inputRef.current) {
      const dt = new DataTransfer()
      compressed.forEach((c) => dt.items.add(c))
      inputRef.current.files = dt.files
    }
    if (fromFallback && fallbackRef.current) {
      // Clear the fallback so a re-open of its picker doesn't show a stale selection.
      fallbackRef.current.value = ''
    }

    onFilesSelected?.(compressed)
    onChange?.(e)
  }

  return (
    <>
      {/*
        Two heights matter on a file input, and only one of them is the
        element. The row itself gets `TAP_MD`; the thing an iPhone actually
        renders and a thumb actually lands on is the native
        `::file-selector-button` inside it, which every call site had left at
        its own padding (`EagerUploader` passes `file:py-1.5` → a ~30px button
        in a 32px row). `file:min-h-[44px]` sizes the button itself, and it
        reverts at `md` so the desktop chip keeps the compact look it has now.
        Call-site classes still win — `cn` puts them last, which is what keeps
        the four detail pages that pass `className="sr-only"` (their wrapping
        label is the real target) working exactly as before.
      */}
      <input
        {...rest}
        ref={inputRef}
        type="file"
        accept={accept}
        capture={capture}
        onChange={handleChange}
        className={cn(TAP_MD, 'file:min-h-[44px] md:file:min-h-0', className)}
      />
      {/* tap-ok: `display:none` fallback input — never rendered; the visible button below clicks it programmatically */}
      <input
        ref={fallbackRef}
        type="file"
        accept={accept}
        multiple={rest.multiple}
        disabled={rest.disabled}
        onChange={handleChange}
        style={{ display: 'none' }}
        aria-hidden="true"
        tabIndex={-1}
      />
      {/* Help for a phone camera that will not open; on a mouse/keyboard device the main input is already a plain file chooser, so it is only shown for a coarse primary pointer. */}
      <button
        type="button"
        onClick={() => fallbackRef.current?.click()}
        disabled={rest.disabled}
        className={`hidden [@media(pointer:coarse)]:inline-flex items-center text-xs text-blue-600 underline mt-1 ${TAP_MD}`}
      >
        {t.fallbackLink}
      </button>
      {sourceFieldName && (
        <input type="hidden" name={sourceFieldName} value={source} />
      )}
      {busy && (
        <p className="text-xs text-gray-500 mt-1">{t.optimizing}</p>
      )}
      {error && (
        <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1 mt-1">
          {error}
        </p>
      )}
    </>
  )
})

export default PhotoInput
