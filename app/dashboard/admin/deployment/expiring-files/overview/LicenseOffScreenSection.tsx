// app/dashboard/admin/deployment/expiring-files/overview/LicenseOffScreenSection.tsx
// Security License expiry dates changed WITHOUT the 201 screens (writer 'other' in
// doc201_license_changes), counted per PHT week, plus the latest few. "Made without the 201 screens" is writer-path attribution,
// not proof of who did it. A failed read says "Couldn't load", never 0; a week the log could not see says "Not tracked", never 0.
// A server component: the weekly counts and the latest ten are computed here, and only those ten rows go to the client list.

import 'server-only'
import { PhtDate } from '@/components/datetime/PhtDate'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import {
  OFFSCREEN_LATEST, OFFSCREEN_WEEKS, latestOffScreen, weeklyOffScreenCounts,
} from '@/lib/doc201/license-offscreen'
import { cn } from '@/lib/utils'
import type { OffScreenCardData } from './queries'
import LicenseOffScreenList from './LicenseOffScreenList'
import SectionCard from './SectionCard'

const TITLE = 'Licence changes made without the 201 screens'
const LATEST_ID = 'offscreen-latest-heading'

export default function LicenseOffScreenSection({ data, today }: { data: OffScreenCardData; today: string }) {
  if (!data.ok) {
    return (
      <SectionCard title={TITLE}>
        <div className="mt-3"><LoadFailedAlert what="the licence changes" /></div>
      </SectionCard>
    )
  }

  const weeks = weeklyOffScreenCounts(data.rows, today, data.trackingStart)
  const latest = latestOffScreen(data.rows, OFFSCREEN_LATEST)
  const total = weeks.reduce((s, w) => s + (w.count ?? 0), 0)

  return (
    <SectionCard
      title={TITLE}
      description={
        <p>
          Security licence expiry dates changed by something other than the 201 screens and the import (for example a direct edit). Last {OFFSCREEN_WEEKS} weeks, Monday to Sunday, Manila time.
        </p>
      }
      actions={data.trackingStart && (
        <p className="text-xs text-muted-foreground" data-testid="offscreen-since">
          Since <PhtDate instant={data.trackingStart} />
        </p>
      )}
    >

      <ul className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4" aria-label="Changes per week">
        {weeks.map((w) => (
          <li key={w.weekStart} className="rounded-md border border-border px-3 py-2" data-testid="offscreen-week">
            {w.count === null ? (
              <p className="text-sm font-medium text-muted-foreground">Not tracked</p>
            ) : (
              <p className={cn('text-xl font-semibold tabular-nums', w.count > 0 ? 'text-warning-fg' : 'text-foreground')}>{w.count}</p>
            )}
            <p className="mt-0.5 text-xs font-medium text-foreground">
              {w.isCurrent ? 'This week' : <>Week of <PhtDate ymd={w.weekStart} /></>}
            </p>
            {w.status === 'partial' && <p className="text-xs text-muted-foreground">partial week</p>}
          </li>
        ))}
      </ul>

      {latest.length === 0 ? (
        <div className="mt-3 rounded-lg border">
          <EmptyState
            kind="nothing-yet"
            message={total === 0 ? `No licence changes were made outside the 201 screens in these ${OFFSCREEN_WEEKS} weeks.` : 'No changes to list.'}
          />
        </div>
      ) : (
        <div className="mt-3 space-y-2">
          <h3 id={LATEST_ID} className="text-xs font-medium text-muted-foreground">Latest {latest.length === 1 ? 'change' : `${latest.length} changes`}</h3>
          <LicenseOffScreenList rows={latest} labelledBy={LATEST_ID} />
        </div>
      )}
    </SectionCard>
  )
}
