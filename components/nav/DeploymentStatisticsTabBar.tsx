'use client'

import { usePathname, useSearchParams } from 'next/navigation'
import { LinkTabs } from '@/components/ui/link-tabs'

const BASE = '/dashboard/admin/deployment/statistics'

const TABS = [
  { label: 'Overview',     href: BASE },
  { label: 'Daily Report', href: `${BASE}/summary` },
  { label: 'Departmental KPIs', href: `${BASE}/kpis` },
  { label: 'Discipline',   href: `${BASE}/discipline` },
  { label: 'Demand trends', href: `${BASE}/demand` },
  { label: 'Movements',    href: `${BASE}/movements` },
  { label: 'Operations',   href: `${BASE}/operations` },
  { label: 'Manual Entry', href: `${BASE}/manual` },
]

// Every tab except Overview lives at its own path segment, so Overview is
// "active" for BASE and for nothing else. Derived from TABS rather than
// hand-listed: a new tab added above used to need a matching `!startsWith`
// line here, and forgetting it lit Overview up on the new tab too.
const SUB_TAB_HREFS = TABS.filter((t) => t.href !== BASE).map((t) => t.href)

// Past digests is a page under the statistics section but NOT a tab: no tab lights up for it, and the tabs'
// range/granularity params (which that page does not read) are not carried off it.
const DIGESTS_HREF = `${BASE}/digests`

export default function DeploymentStatisticsTabBar() {
  const pathname = usePathname()
  const onDigests = pathname.startsWith(DIGESTS_HREF)
  // Carry the page's range/granularity filter params across tab switches —
  // only the filter bar (rendered inside each page) writes params; this is
  // a read-only consumer. (LinkTabs links carry no query string of their own, so the hrefs below do.)
  const search = useSearchParams()
  const qs = onDigests ? '' : search.toString()

  function isActive(href: string): boolean {
    if (onDigests) return false
    if (href === BASE) {
      return (
        pathname === BASE ||
        (pathname.startsWith(BASE) && !SUB_TAB_HREFS.some((h) => pathname.startsWith(h)))
      )
    }
    return pathname.startsWith(href)
  }

  return (
    <LinkTabs
      label="Deployment statistics sections"
      current={TABS.find((t) => isActive(t.href))?.href ?? ''}
      items={TABS.map((t) => ({ id: t.href, label: t.label, href: qs ? `${t.href}?${qs}` : t.href }))}
    />
  )
}
