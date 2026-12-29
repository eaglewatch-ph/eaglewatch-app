// app/dashboard/photo/page.tsx
//
// The way back from sign-in to a /media/ link someone opened while signed out: sign-in only returns to /dashboard paths, so
// middleware sends them here with the link in ?src=. Only the app's own link in its one spelling is followed.

import { redirect } from 'next/navigation'
import { isCanonicalMediaLink } from '@/lib/storage/media-ref'

export const metadata = { title: 'Photo' }

export default async function PhotoLinkPage({ searchParams }: { searchParams: Promise<{ src?: string | string[] }> }) {
  const { src } = await searchParams
  if (typeof src === 'string' && isCanonicalMediaLink(src)) redirect(src)
  return <p className="p-6 text-sm text-muted-foreground">This photo link is not valid.</p>
}
