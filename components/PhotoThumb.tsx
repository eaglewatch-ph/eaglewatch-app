'use client'

// A photo as a SMALL picture in a list or grid (PR #1533 part B). The phone stores a ~320 px copy next to every photo it uploads
// (`<key>.thumb.jpg`, lib/storage/photo-thumb.ts); this shows that copy and falls back to the original when it is not there (photos
// uploaded before thumbnails existed, an upload whose thumbnail failed, a guard-movements/ key, a URL that is not a public photos URL).
//
// Use it where MANY photos render (sound-off cards, DMC cells, arrival lists, DAR evidence grids). NEVER for a full-size viewer: the
// lightbox / "open in new tab" targets keep the original URL.
//
// Fallback cases: (1) the error event fires after hydration -> onError swaps to the original; (2) the thumbnail already 404ed before React
// attached the handler (server-rendered <img>) -> the mount effect sees complete && naturalWidth === 0 and swaps. One swap only: if the
// original fails too, the browser's own broken-image behaviour applies, exactly as an <img src={original}> did before.

import { photoHref } from '@/lib/storage/media-href'
import { useEffect, useRef, useState, type ImgHTMLAttributes } from 'react'
import { thumbUrlFor } from '@/lib/storage/photo-thumb'

type Props = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & {
  /** The ORIGINAL photo URL (what is stored in the row). */
  src: string
  alt: string
}

export default function PhotoThumb({ src: stored, alt, onError, ...rest }: Props) {
  const src = photoHref(stored)
  const thumb = src === null ? null : thumbUrlFor(src)
  // Remember WHICH src failed, so a new src starts over with its own thumbnail without an effect to reset state.
  const [failedFor, setFailedFor] = useState<string | null>(null)
  const useOriginal = thumb === null || (src !== null && failedFor === src)
  const ref = useRef<HTMLImageElement>(null)

  useEffect(() => {
    const el = ref.current
    if (thumb !== null && failedFor !== src && el && el.complete && el.naturalWidth === 0) setFailedFor(src)
  }, [thumb, src, failedFor])

  if (src === null) return <span className={rest.className}>No photo</span>

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      ref={ref}
      {...rest}
      src={useOriginal ? src : thumb}
      alt={alt}
      onError={(e) => {
        if (!useOriginal) setFailedFor(src)
        onError?.(e)
      }}
    />
  )
}
