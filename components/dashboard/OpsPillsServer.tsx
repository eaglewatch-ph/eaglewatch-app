// components/dashboard/OpsPillsServer.tsx
// Async RSC wrapper so OpsPills can be Suspense-streamed without blocking TTFB.
// AdminDashboard wraps this in <Suspense> + <CardErrorBoundary> — the actual
// 'use client' OpsPills component handles all interactivity.

import { getOpsPills, type OpsPill } from '@/lib/dashboard/actions/ops-pills'
import { OpsPills } from './OpsPills'

export async function OpsPillsServer() {
  const pills = await getOpsPills().catch((err) => {
    console.error('[dashboard] getOpsPills failed:', err)
    return [] as OpsPill[]
  })
  return <OpsPills pills={pills} />
}
