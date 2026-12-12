// components/dashboard/ExpiryCalendarCard.tsx
// Tier-5 7-day expiry calendar (spec §4) — full-width plain JSX like
// AnomaliesCard, NOT a registry card (registry double-renders full-width).
// Renders nothing when the viewer can see neither source.

import { CardShell } from '@/components/dashboard/CardShell'
import { getExpiryCalendar } from '@/lib/dashboard/health/expiry-calendar'
import { ExpiryCalendarStrip } from './ExpiryCalendarStrip'

export async function ExpiryCalendarCard() {
  const data = await getExpiryCalendar()
  if (!data) return null

  const total = data.items.length
  const expiringToday = data.items.some(i => i.date === data.days[0].date)

  const sourcesLabel = [
    data.canSeeDocs ? 'employee documents' : null,
    data.canSeeIdof ? 'temporary IDOF augmentations' : null,
  ].filter(Boolean).join(' · ')

  return (
    <CardShell
      cardKey="expiry-calendar"
      title="Expiring This Week"
      subtitle={`Next 7 days · ${sourcesLabel}`}
      heroNum={total > 0 ? total : undefined}
      severity={expiringToday ? 'warn' : 'ok'}
      asOfMs={data.asOfMs}
      viewAllHref={data.canSeeDocs ? '/dashboard/admin/deployment/expiring-files?window=7' : undefined}
      viewAllLabel="Document register →"
    >
      {total === 0 ? (
        <>
          <ExpiryCalendarStrip days={data.days} items={data.items} />
          <p className="mt-2 text-xs text-gray-400">Nothing expiring this week.</p>
        </>
      ) : (
        <ExpiryCalendarStrip days={data.days} items={data.items} />
      )}
    </CardShell>
  )
}
