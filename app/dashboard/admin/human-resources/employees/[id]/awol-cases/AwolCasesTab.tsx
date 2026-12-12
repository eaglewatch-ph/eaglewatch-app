// app/dashboard/admin/human-resources/employees/[id]/awol-cases/AwolCasesTab.tsx
import Link from 'next/link'
import RecordTabShell from '../_shared/RecordTabShell'
import DisciplineCaseChip from '@/components/awol/DisciplineCaseChip'
import { RepeatAwolBadge } from '@/components/awol/RepeatAwolBadge'
import { awolCaseHref, awolCaseTab } from '@/lib/awol/links'
import { type CaseHistory } from '@/lib/awol/profile-history'
import NoticeProgressDots from './NoticeProgressDots'
import NoticeTimeline from './NoticeTimeline'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

function fmt(d: string | null | undefined): string {
  return d ? d.slice(0, 10) : '—'
}

function BouncedChip() {
  return (
    <span className="inline-flex items-center rounded-full bg-red-100 text-red-700 px-1.5 py-0.5 text-[11px] font-medium">
      address bounced
    </span>
  )
}

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-gray-400">{label}</dt>
      <dd className="text-sm text-gray-800">{value || '—'}</dd>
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
}: {
  cases: CaseHistory[]
  priorCount: number
  guardId: string
  resolverNames: Record<string, string>
  canViewLetters: boolean
}) {
  return (
    <RecordTabShell title="AWOL Cases" slug="awol-cases" count={cases.length} canEdit={false}>
      {priorCount >= 1 && (
        <div className="mb-3">
          <RepeatAwolBadge priorCount={priorCount} />
        </div>
      )}
      {cases.length === 0 ? (
        <p className="text-sm text-gray-500">No AWOL cases on record.</p>
      ) : (
        <div className="space-y-3">
          {cases.map((c) => {
            const link = { confirmedAt: c.confirmedAt, closedAt: c.closedAt }
            const tab = awolCaseTab(link)
            return (
              <div key={c.id} className="rounded-lg border border-gray-200 bg-white p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-gray-800">{c.statusLabel}</span>
                    {c.bounced && <BouncedChip />}
                    {c.linkedIas && (
                      <DisciplineCaseChip iasId={c.linkedIas.id} blotterCaseNo={c.linkedIas.blotterCaseNo} />
                    )}
                  </span>
                  <Link
                    href={awolCaseHref(guardId, link)}
                    className={cn('inline-flex items-center text-xs font-medium text-blue-600 hover:underline whitespace-nowrap', TAP_MD)}
                  >
                    View case ({TAB_LABEL[tab] ?? tab}) →
                  </Link>
                </div>

                {c.isOpen && c.currentSequence > 0 && <NoticeProgressDots currentSequence={c.currentSequence} />}

                <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                  <Field label="Opened" value={fmt(c.openedAt)} />
                  <Field label="Confirmed" value={fmt(c.confirmedAt)} />
                  <Field label="Last duty" value={fmt(c.lastDutyDate)} />
                  <Field label="AO control no." value={c.aoControlNo} />
                  <Field label="Reason" value={c.reasonLabel} />
                  <Field label="Detected via" value={c.detectionReason?.replace(/_/g, ' ')} />
                </dl>

                {!c.isOpen && (
                  <p className="text-xs text-gray-500">
                    Closed — {c.outcome ?? 'resolved'}
                    {c.closingMovementId && (
                      <>
                        {' · '}
                        {/* tap-ok: inline prose link mid-sentence ("Closed — … · view closing movement") — 44px would break the paragraph */}
                        <Link
                          href={`/dashboard/admin/deployment/guard-movement?focus=${c.closingMovementId}`}
                          className="text-blue-600 hover:underline"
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
