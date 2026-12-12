import { fetchSharedUir } from '@/lib/uir/fetch-shared-uir'
import { publicPhotoUrl } from '@/lib/uir/public-share'
import type { Metadata } from 'next'
import { SharedUirView } from './SharedUirView'

export const dynamic = 'force-dynamic'

// Incident data is sensitive — keep tokenized share pages out of search indexes
// even if a client ever pastes the link somewhere crawlable. The fetcher is
// cache()d, so this shares one execution with the page render below.
export async function generateMetadata({ params }: { params: Promise<{ token: string }> }): Promise<Metadata> {
  const { token } = await params
  const uir = await fetchSharedUir(token)
  const ref = typeof uir === 'object' && uir !== null ? uir.uir_ref : null
  return {
    title: ref ? `Incident Report — ${ref}` : 'Incident Report',
    robots: { index: false, follow: false },
  }
}

function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="mx-auto max-w-md p-8 text-center">
      <h1 className="text-lg font-bold text-zinc-900">{title}</h1>
      <p className="mt-2 text-sm text-zinc-600">{children}</p>
    </main>
  )
}

export default async function SharedUirPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const result = await fetchSharedUir(token)
  if (result === 'unavailable') {
    return (
      <Shell title="This report is temporarily unavailable.">
        We couldn&apos;t load this incident report just now. Please try again in a few minutes.
      </Shell>
    )
  }
  if (result === 'disabled') {
    return (
      <Shell title="Incident sharing is turned off">
        Public incident-report sharing is currently disabled by Eagle Watch. Please contact us for this report.
      </Shell>
    )
  }
  if (!result) {
    return (
      <Shell title="Link expired or invalid">
        This incident-report link is no longer valid. Please contact Eagle Watch.
      </Shell>
    )
  }
  const uir = result
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  const photoUrls = uir.photo_paths.map((p) => publicPhotoUrl(p, supabaseUrl))
  return <SharedUirView uir={uir} photoUrls={photoUrls} />
}
