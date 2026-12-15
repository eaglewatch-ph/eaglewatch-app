import Link from 'next/link'
import { Eye } from 'lucide-react'
import { getGuardRecords, getGuardCertifications, getGuardCurriculumCertifications, getGuardEmploymentHistory, isAdminViewer } from '../loader'
import { CertificateLink } from '@/components/training/CertificateLink'
import { CompletionBadge } from '@/components/training/CompletionBadge'
import { EmploymentHistoryList } from '@/components/experience/EmploymentHistoryList'
import { TAP_MD } from '@/lib/ui/tap-target'
import { Button } from '@/components/ui/button'
import { PageHeading } from '@/components/ui/page-heading'
import { StatusChip } from '@/components/ui/status-chip'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { TrainingReadError } from '@/lib/training/read-error'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

export const metadata = { title: 'Training Records' }


function fmtDay(d: string | null): string {
  if (!d) return '—'
  return new Date(d).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric' })
}

/** One section's read: its rows, or `failed` when only that read errored. Anything that is not a
 *  TrainingReadError (a redirect, a bug) is rethrown so it keeps its normal handling. */
function settled<T>(r: PromiseSettledResult<T>): { ok: true; value: T } | { ok: false } {
  if (r.status === 'fulfilled') return { ok: true, value: r.value }
  if (r.reason instanceof TrainingReadError) return { ok: false }
  throw r.reason
}

export default async function RecordsPage({
  searchParams,
}: {
  searchParams: Promise<{ as?: string }>
}) {
  const { as } = await searchParams
  // Certificates are HR-issued: admins download the PDF, guards see completion
  // status only. Same rule the certificate route enforces server-side.
  const isAdmin = await isAdminViewer()
  const preview = Boolean(as) && isAdmin
  const target = preview ? as : undefined
  const [rowsRes, certsRes, curriculaRes, employmentRes] = await Promise.allSettled([
    getGuardRecords(target),
    getGuardCertifications(target),
    getGuardCurriculumCertifications(target),
    getGuardEmploymentHistory(target),
  ])
  const rows = settled(rowsRes)
  const certs = settled(certsRes)
  const curricula = settled(curriculaRes)
  // Service history is not a training read: it keeps today's behaviour (a rejection surfaces).
  if (employmentRes.status === 'rejected') throw employmentRes.reason
  const employment = employmentRes.value
  const previewAs = preview ? as : undefined
  const homeHref = preview ? `/dashboard/training?as=${as}` : '/dashboard/training'
  return (
    <div className="space-y-4">
      {preview && (
        <div className="flex items-center gap-2 rounded-xl border border-warning-border bg-warning-surface px-4 py-2.5 text-sm text-warning-fg">
          <Eye className="size-4 shrink-0" aria-hidden="true" />
          <span><span className="font-semibold">Preview — read only.</span> Viewing this guard&apos;s records.</span>
        </div>
      )}
      <PageHeading
        title="My records"
        secondary={
          <Button asChild variant="outline" className={TAP_MD}>
            {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
            <Link href={homeHref}>Back to training</Link>
          </Button>
        }
      />
      {employment && employment.history.employments.length > 0 && (
        <section className="rounded-xl border bg-card p-4">
          <EmploymentHistoryList
            history={employment.history}
            today={employment.today}
            heading="Service history"
          />
        </section>
      )}
      {!curricula.ok ? (
        <LoadFailedAlert what={isAdmin ? 'the curriculum certificates' : 'your completed tracks'} />
      ) : curricula.value.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-foreground">{isAdmin ? 'Curriculum certificates' : 'Completed tracks'}</h2>
          <ul className="space-y-2">
            {curricula.value.map((cu) => (
              <li key={cu.curriculumId} className="flex items-center justify-between gap-3 rounded-xl border bg-card p-4">
                <div className="min-w-0">
                  <p className="break-words font-medium text-foreground">{cu.name}</p>
                  <p className="text-xs text-muted-foreground">Completed {fmtDay(cu.completedAt)}</p>
                </div>
                {isAdmin ? (
                  <CertificateLink
                    scope="curriculum"
                    id={cu.curriculumId}
                    previewAs={previewAs}
                    subjectName={cu.name}
                    className="shrink-0"
                  />
                ) : (
                  <CompletionBadge className="shrink-0" />
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {!certs.ok ? (
        <LoadFailedAlert what={isAdmin ? 'the module certifications' : 'your completed modules'} />
      ) : certs.value.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-foreground">{isAdmin ? 'Module certifications' : 'Completed modules'}</h2>
          <ul className="space-y-2">
            {certs.value.map((c) => (
              <li key={`${c.moduleId}-${c.cycle}`} className="rounded-xl border bg-card p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="break-words font-medium text-foreground">{c.moduleTitle}</p>
                    <p className="text-xs text-muted-foreground">
                      {c.source === 'initial' ? 'Initial completion' : c.source === 'recert' ? 'Re-certification' : 'Retake'}
                      {c.cycle > 1 ? ` · cycle ${c.cycle}` : ''}
                      {c.dueAt ? ` · next due ${fmtDay(c.dueAt)}` : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {c.recertState === 'due_soon' && <StatusChip tone="warning" icon="attention">Due soon</StatusChip>}
                    {c.recertState === 'overdue' && <StatusChip tone="danger">Refresher due</StatusChip>}
                    <span className="text-xs tabular-nums text-muted-foreground">{fmtDay(c.completedAt)}</span>
                    {c.completedAt && c.cycle > 0 && !c.superseded && (
                      isAdmin
                        ? <CertificateLink scope="module" id={c.moduleId} previewAs={previewAs} subjectName={c.moduleTitle} />
                        : <CompletionBadge />
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="space-y-2">
        <h2 className="text-sm font-semibold text-foreground">Activity</h2>
        {!rows.ok ? (
          <LoadFailedAlert what="your training activity" />
        ) : rows.value.length === 0 ? (
          <EmptyState kind="nothing-yet" message="No training activity yet." />
        ) : (
          <ul className="space-y-2">
            {rows.value.map((r, i) => (
              <li key={`${r.kind}-${r.lessonId}-${i}`} className="rounded-xl border bg-card p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="break-words font-medium text-foreground">{r.lessonTitle}</p>
                    <p className="text-xs text-muted-foreground">
                      {r.moduleTitle}
                      {r.kind === 'acknowledgement' && ' · acknowledged'}
                      {r.kind === 'lesson' && ' · completed'}
                      {r.kind === 'exam' && ` · exam ${r.passed ? 'passed' : 'not passed'} · ${r.scorePct ?? '—'}%`}
                    </p>
                    {r.signatureText && (
                      <p className="break-words text-xs text-muted-foreground">Signed: {r.signatureText}</p>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {r.kind === 'exam' && (
                      <StatusChip tone={r.passed ? 'success' : 'neutral'}>{r.passed ? 'Pass' : 'Not passed'}</StatusChip>
                    )}
                    <span className="text-xs tabular-nums text-muted-foreground"><PhtDateTime value={r.at} preset="medium" /></span>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
