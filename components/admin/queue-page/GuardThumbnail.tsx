// components/admin/queue-page/GuardThumbnail.tsx
//
// Photo thumbnail with deterministic initials fallback (N4 from brainstorm).
// Rules — see brainstorm §3f bullet "Empty-photo fallback is mandatory":
//   - No <img onError> broken-icon flash — render the fallback unconditionally
//     when `photoUrl` is not a non-empty string.
//   - Fallback = 1-2 initials from `fullName` inside a colored circle.
//   - Color = deterministic hash of `id` → HSL hue (consistent across pages).
//   - Same dimensions as the photo variant — zero layout shift.

import { photoHref } from '@/lib/storage/media-href'
import PhotoImage from '@/components/PhotoImage'

type Props = {
  id: string
  fullName: string | null | undefined
  photoUrl?: string | null
  size?: number              // px; default 32
  className?: string
}

function initialsFor(fullName: string | null | undefined): string {
  if (!fullName) return '?'
  const trimmed = fullName.trim()
  // Filipino name format: "LastName, FirstName MiddleName MI."
  // Use last-name initial + first-name initial (second word after the comma).
  const commaIdx = trimmed.indexOf(',')
  if (commaIdx > 0) {
    const lastName = trimmed.slice(0, commaIdx).trim()
    const firstName = trimmed.slice(commaIdx + 1).trim().split(/\s+/)[0] ?? ''
    if (lastName && firstName) return (lastName[0]! + firstName[0]!).toUpperCase()
  }
  const parts = trimmed.split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0][0]!.toUpperCase()
  return (parts[0][0]! + parts[parts.length - 1][0]!).toUpperCase()
}

function hueFor(id: string): number {
  let h = 0
  for (let i = 0; i < id.length; i++) h = ((h << 5) - h + id.charCodeAt(i)) | 0
  return Math.abs(h) % 360
}

export default function GuardThumbnail({ id, fullName, photoUrl, size = 32, className }: Props) {
  const dim = `${size}px`
  const src = photoHref(photoUrl)
  if (src) {
    // width/height props feed Next.js srcset generation; inline style locks
    // the rendered CSS dimensions so a parent's max-width rule can't shrink it.
    return (
      <PhotoImage
        src={src}
        alt={fullName ?? 'Guard photo'}
        width={size}
        height={size}
        className={`rounded-full object-cover ${className ?? ''}`}
        style={{ width: dim, height: dim }}
      />
    )
  }
  const hue = hueFor(id)
  return (
    <span
      className={`inline-flex items-center justify-center rounded-full text-white font-medium ${className ?? ''}`}
      style={{
        width: dim, height: dim,
        backgroundColor: `hsl(${hue} 55% 45%)`,
        fontSize: Math.max(10, Math.round(size * 0.4)),
      }}
      aria-label={fullName ?? 'Guard'}
    >
      {initialsFor(fullName)}
    </span>
  )
}
