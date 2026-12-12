import { fetchSharedInspection } from '@/lib/inspections/fetch-shared-inspection'
import type { Metadata } from 'next'
import { SharedInspectionView } from './SharedInspectionView'

export const dynamic = 'force-dynamic'

// Inspection data is sensitive — keep tokenized share pages out of search indexes
// even if a client ever pastes the link somewhere crawlable. The fetcher is
// cache()d, so this shares one execution with the page render below.
// DET-shape inspections carry no inspection_ref — generic title.
export async function generateMetadata({ params }: { params: Promise<{ token: string }> }): Promise<Metadata> {
  const { token } = await params
  const res = await fetchSharedInspection(token)
  const ref = typeof res === 'object' && res !== null && res.shape === 'sp' ? res.data.inspection_ref : null
  return {
    title: ref ? `Inspection Report — ${ref}` : 'Inspection Report',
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

export default async function SharedInspectionPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const res = await fetchSharedInspection(token)
  if (res === 'unavailable') {
    return (
      <Shell title="This report is temporarily unavailable.">
        We couldn&apos;t load this inspection report just now. Please try again in a few minutes.
      </Shell>
    )
  }
  if (res === 'disabled') {
    return (
      <Shell title="Inspection sharing is turned off.">
        Public inspection sharing is currently disabled by Eagle Watch. Please contact us for this report.
      </Shell>
    )
  }
  if (!res) {
    return (
      <Shell title="Link expired or invalid.">
        This inspection link is no longer valid. Please contact Eagle Watch.
      </Shell>
    )
  }
  const brand = res.kind === 'ps_sp' || res.kind === 'ps_det' ? 'planet_sports' : 'mcdonalds'
  return (
    <SharedInspectionView
      shape={res.shape}
      data={res.data}
      supabaseUrl={process.env.NEXT_PUBLIC_SUPABASE_URL!}
      brand={brand}
    />
  )
}
