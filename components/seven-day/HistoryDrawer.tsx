'use client'

// Per-day history of a streak: every link between a day and a justification (live and superseded, with the evidence snapshot taken then)
// plus the reasons and approvals recorded on the old Non-Compliance menu before the new flow went live (deviation_actions, keyed by guard + date).
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { StatusChip } from '@/components/ui/status-chip'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { REASON_PRESET_LABELS } from '@/lib/seven-day/presets'
import type { SevenDayGroup, SevenDayLink } from '@/lib/seven-day/types'
import type { DeviationActionRecord } from '@/components/reports/NonComplianceDashboard'
import { guardLabel, legacyKeyFor } from './helpers'

const SUPERSEDED_TEXT: Record<NonNullable<SevenDayLink['superseded_reason']>, string> = {
  voided: 'The day stopped counting as a 7th day',
  site_changed: 'The day moved to another site',
  resubmitted: 'Replaced by a newer justification',
  restored: 'The day counted again',
  reopened: 'Reopened by an approver',
}
const LEGACY_TYPE: Record<DeviationActionRecord['actionType'], string> = { reason: 'Reason', for_discipline: 'For discipline', approved: 'Approved' }

export function HistoryDrawer({ group, legacy, legacyLoadFailed, onClose }: { group: SevenDayGroup; legacy: Record<string, DeviationActionRecord[]>; legacyLoadFailed: boolean; onClose: () => void }) {
  return (
    <Sheet open onOpenChange={(o) => { if (!o) onClose() }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>History · {guardLabel(group)}</SheetTitle>
          <SheetDescription>Streak from <PhtDate ymd={group.streak_start} />. Newest justification last.</SheetDescription>
        </SheetHeader>
        <div className="space-y-5 px-4 pb-6">
          {group.days.map((day) => {
            const old = legacy[legacyKeyFor(group.guard_id, day.work_date)] ?? []
            return (
              <section key={day.id} aria-label={`History of ${day.work_date}`} className="space-y-2">
                <h3 className="text-sm font-semibold"><PhtDate ymd={day.work_date} /> · day {day.day_number}</h3>
                {legacyLoadFailed && <p className="text-sm text-muted-foreground">Earlier reasons could not be loaded. Reload to try again.</p>}
                {!legacyLoadFailed && day.links.length === 0 && old.length === 0 && <p className="text-sm text-muted-foreground">Nothing recorded yet.</p>}
                {day.links.map((l) => (
                  <div key={l.id} className="rounded-md border p-3 text-sm space-y-1 break-words">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusChip tone={l.live ? 'info' : 'neutral'}>{l.live ? 'Current' : 'Superseded'}</StatusChip>
                      <span className="text-muted-foreground">{l.detachment_name_snapshot}</span>
                    </div>
                    {l.submission && (
                      <p>{REASON_PRESET_LABELS[l.submission.reason_preset]} — {l.submission.reason_text}
                        <span className="block text-xs text-muted-foreground">{l.submission.submitted_by_name ?? '—'} · <PhtDateTime value={l.submission.created_at} preset="medium" /></span>
                      </p>
                    )}
                    {l.decision && (
                      <p>{l.decision.outcome}{l.decision.note ? `: ${l.decision.note}` : ''}
                        <span className="block text-xs text-muted-foreground">{l.decision.decided_by_name ?? '—'} · <PhtDateTime value={l.decision.created_at} preset="medium" /></span>
                      </p>
                    )}
                    {!l.live && l.superseded_reason && <p className="text-xs text-muted-foreground">{SUPERSEDED_TEXT[l.superseded_reason]}</p>}
                  </div>
                ))}
                {old.map((a) => (
                  <div key={a.id} className="rounded-md border border-dashed p-3 text-sm break-words">
                    <StatusChip tone="neutral">Before the new flow · {LEGACY_TYPE[a.actionType]}</StatusChip>
                    {a.reason && <p className="mt-1">{a.reason}</p>}
                    <p className="text-xs text-muted-foreground">{a.submittedByName} · <PhtDateTime value={a.submittedAt} preset="medium" /></p>
                  </div>
                ))}
              </section>
            )
          })}
        </div>
      </SheetContent>
    </Sheet>
  )
}
