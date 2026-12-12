// components/clients/ClientLogo.tsx
//
// Client brand logo with deterministic monogram fallback (Map Program Track C).
// - logoUrl present → next/image in a white tile, object-contain (logos are
//   rarely square; never crop them).
// - no logoUrl → 2-letter initials on a color hashed from the client NAME
//   (lib/clients/logo.ts) — same brand = same color on every surface.
// - Same dimensions either way — zero layout shift.

import Image from 'next/image'
import { clientColor, clientInitials } from '@/lib/clients/logo'

type Props = {
  name: string
  logoUrl?: string | null
  size?: number              // px; default 32
  className?: string
}

export default function ClientLogo({ name, logoUrl, size = 32, className }: Props) {
  const dim = `${size}px`
  if (logoUrl) {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-lg border border-gray-200 bg-white ${className ?? ''}`}
        style={{ width: dim, height: dim, padding: Math.max(2, Math.round(size * 0.08)) }}
      >
        <Image
          src={logoUrl}
          alt={`${name} logo`}
          width={size}
          height={size}
          className="h-full w-full object-contain"
        />
      </span>
    )
  }
  return (
    <span
      className={`inline-flex shrink-0 select-none items-center justify-center rounded-lg font-semibold text-white ${className ?? ''}`}
      style={{
        width: dim, height: dim,
        backgroundColor: clientColor(name),
        fontSize: Math.max(9, Math.round(size * 0.38)),
      }}
      aria-label={name}
    >
      {clientInitials(name)}
    </span>
  )
}
