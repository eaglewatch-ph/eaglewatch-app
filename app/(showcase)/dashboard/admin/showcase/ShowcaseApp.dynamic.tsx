// app/(showcase)/dashboard/admin/showcase/ShowcaseApp.dynamic.tsx
'use client'

import nextDynamic from 'next/dynamic'
import type { ShowcaseData } from './load'

// maplibre-gl is browser-only (WebGL + workers) — same ssr:false pattern as
// the ops map's MapView.dynamic.tsx. The GL bundle loads ONLY on this route.
const Inner = nextDynamic(() => import('./ShowcaseApp'), {
  ssr: false,
  loading: () => (
    <div className="flex h-full w-full items-center justify-center bg-[#0a0f1c] text-sm text-slate-400">
      Preparing showcase…
    </div>
  ),
})

export default function ShowcaseAppDynamic(props: { data: ShowcaseData }) {
  return <Inner {...props} />
}
