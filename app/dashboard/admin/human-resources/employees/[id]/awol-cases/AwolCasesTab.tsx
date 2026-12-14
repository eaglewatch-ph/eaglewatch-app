// app/dashboard/admin/human-resources/employees/[id]/awol-cases/AwolCasesTab.tsx
import Link from 'next/link'
import RecordTabShell from '../_shared/RecordTabShell'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { StatusChip } from '@/components/ui/status-chip'
import { PhtDate } from '@/components/datetime/PhtDate'
import DisciplineCaseChip from '@/components/awol/DisciplineCaseChip'
import { RepeatAwolBadge } from '@/components/awol/RepeatAwolBadge'
import { awolCaseHref, awolCaseTab } from '@/lib/awol/links'
import { type CaseHistory } from '@/lib/awol/profile-history'
import NoticeProgressDots from './NoticeProgressDots'
import NoticeTimeline from './NoticeTimeline'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// A timestamptz column shows its Manila day; a `date` column is a date-only key (never a UTC slice).
function ts(d: string | null | undefined): React.ReactNode {
  return d ? <PhtDate instant={d} /> : '—'
}
function day(d: string | null | undefined): React.ReactNode {
  return d ? <PhtDate ymd={d} /> : '—'
}

function BouncedChip() {
  return <StatusChip tone="danger">address bounced</StatusChip>
}

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm text-foreground">{value || '—'}</dd>
    </div>
  )
}

const TAB_LABEL: Record<string, string> = { review: 'Review', active: 'Active', resolved: 'Resolved' }

export default function AwolCasesTab({
  cases,
  priorCount,
  guardId,
  resolverNames,
  canViewLetters,
  loadFailed = false,
}: {
  cases: CaseHistory[]
  priorCount: number
  guardId: string
  resolverNames: Record<string, string>
  canViewLetters: boolean
  /** The cases or IAS-link read failed: show an alert, never "No AWOL cases on record." or a missing repeat badge. */
  loadFailed?: boolean
}) {
  if (loadFailed) return <LoadFailedAlert what="the AWOL cases" />
  return (
    <RecordTabShell title="AWOL Cases" slug="awol-cases" count={cases.length} canEdit={false}>
      {priorCount >= 1 && (
        <div className="mb-3">
          <RepeatAwolBadge priorCount={priorCount} />
        </div>
      )}
      {cases.length === 0 ? (
        <p className="text-sm text-muted-foreground">No AWOL cases on record.</p>
      ) : (
        <div className="space-y-3">
          {cases.map((c) => {
            const link = { confirmedAt: c.confirmedAt, closedAt: c.closedAt }
            const tab = awolCaseTab(link)
            return (
              <div key={c.id} className="rounded-lg border border-border bg-card p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-foreground">{c.statusLabel}</span>
                    {c.bounced && <BouncedChip />}
                    {c.linkedIas && (
                      <DisciplineCaseChip iasId={c.linkedIas.id} blotterCaseNo={c.linkedIas.blotterCaseNo} />
                    )}
                  </span>
                  <Link
                    href={awolCaseHref(guardId, link)}
                    className={cn('inline-flex items-center text-xs font-medium text-link hover:underline whitespace-nowrap', TAP_MD)}
                  >
                    View case ({TAB_LABEL[tab] ?? tab}) →
                  </Link>
                </div>

                {c.isOpen && c.currentSequence > 0 && <NoticeProgressDots currentSequence={c.currentSequence} />}

                <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                  <Field label="Opened" value={ts(c.openedAt)} />
                  <Field label="Confirmed" value={ts(c.confirmedAt)} />
                  <Field label="Last duty" value={day(c.lastDutyDate)} />
                  <Field label="AO control no." value={c.aoControlNo} />
                  <Field label="Reason" value={c.reasonLabel} />
                  <Field label="Detected via" value={c.detectionReason?.replace(/_/g, ' ')} />
                </dl>

                {!c.isOpen && (
                  <p className="text-xs text-muted-foreground">
                    Closed — {c.outcome ?? 'resolved'}
                    {c.closingMovementId && (
                      <>
                        {' · '}
                        {/* tap-ok: inline prose link mid-sentence ("Closed — … · view closing movement") — 44px would break the paragraph */}
                        <Link
                          href={`/dashboard/admin/deployment/guard-movement?focus=${c.closingMovementId}`}
                          className="text-link hover:underline"
                        >
                          view closing movement
                        </Link>
                      </>
                    )}
                  </p>
                )}

                <NoticeTimeline notices={c.notices} resolverNames={resolverNames} canViewLetters={canViewLetters} />
              </div>
            )
          })}
        </div>
      )}
    </RecordTabShell>
  )
}
