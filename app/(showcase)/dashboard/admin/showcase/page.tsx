// app/(showcase)/dashboard/admin/showcase/page.tsx
//
// Thin server shell (spec §3.4 RSC caution): loads plain JSON-serializable
// data and hands it to the ssr:false client app. No functions, no class
// instances cross the boundary.

import type { Metadata } from 'next'
import { loadShowcaseData } from './load'
import ShowcaseAppDynamic from './ShowcaseApp.dynamic'

export const metadata: Metadata = { title: 'Showcase' }
export const dynamic = 'force-dynamic' // live ops numbers — never serve a static snapshot

export default async function ShowcasePage() {
  const data = await loadShowcaseData()
  return <ShowcaseAppDynamic data={data} />
}
