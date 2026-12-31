'use client'
import { useState, useTransition } from 'react'
import Link from 'next/link'
import { Eye, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { PageHeading } from '@/components/ui/page-heading'
import { Progress } from '@/components/ui/progress'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { CertificateLink } from '@/components/training/CertificateLink'
import { CompletionBadge } from '@/components/training/CompletionBadge'
import { EmploymentHistoryList } from '@/components/experience/EmploymentHistoryList'
import type { GuardPortalHome, GuardModuleView, GuardCurriculumBlock } from '@/types/training'
import { retakeModule } from './actions'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

// `today` is the server's PHT calendar date, noon-UTC anchored — never the
// device clock, or a skewed guard phone can render a different tenure than
// the server HTML and fail hydration.
function tenureFrom(startDate: string | null, today: string): string | null {
  if (!startDate) return null
  const start = new Date(startDate + 'T12:00:00Z')
  const now = new Date(today + 'T12:00:00Z')
  const months = (now.getUTCFullYear() - start.getUTCFullYear()) * 12 + (now.getUTCMonth() - start.getUTCMonth())
  if (months < 1) return 'New'
  if (months < 12) return `${months} mo`
  const y = Math.floor(months / 12), m = months % 12
  return m ? `${y} yr ${m} mo` : `${y} yr`
}

function fmtDate(d: string | null): string {
  if (!d) return '—'
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric' })
}

function fmtTs(d: string | null): string {
  if (!d) return '—'
  return new Date(d).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric' })
}

const DAY_MS = 24 * 60 * 60 * 1000
// `nowMs` is Date.now() from the server render — never read the device clock
// here, or a skewed guard phone can disagree with the server HTML.
function daysUntil(dueAt: string, nowMs: number): number {
  return Math.ceil((Date.parse(dueAt) - nowMs) / DAY_MS)
}

const STATE_CHIP: Record<GuardModuleView['progress']['state'], { label: string; tone: StatusTone }> = {
  not_started: { label: 'Not started', tone: 'neutral' },
  in_progress: { label: 'In progress', tone: 'info' },
  ready_for_exam: { label: 'Ready for exam', tone: 'warning' },
  complete: { label: 'Done', tone: 'success' },
}

function ModuleCard({ m, withAs, previewAs, nowMs }: { m: GuardModuleView; withAs: (href: string) => string; previewAs?: string; nowMs: number }) {
  // resume on the first incomplete lesson; once done, the card still opens
  // the first lesson so a guard can review the module (not a dead self-link).
  const examReady = m.progress.state === 'ready_for_exam'
  const target = examReady && m.examId
    ? `/dashboard/training/exam/${m.id}`
    : (m.resumeLessonId ?? m.lessons[0]?.id ?? null)
  const href = examReady && m.examId
    ? withAs(`/dashboard/training/exam/${m.id}`)
    : (target ? withAs(`/dashboard/training/lesson/${target}`) : withAs('/dashboard/training'))
  // Completed an exam module → offer a one-tap jump back to the answer review
  // (deep-links the exam page straight into review of the passing attempt).
  const showReview = m.progress.state === 'complete' && m.hasExam && Boolean(m.examId)
  const reviewHref = `/dashboard/training/exam/${m.id}?review=1${previewAs ? `&as=${previewAs}` : ''}`
  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      <Link href={href} className={`block p-4 hover:bg-muted ${TAP_ALWAYS}`}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="break-words font-medium text-foreground">{m.title}</p>
            <p className="text-xs text-muted-foreground">
              {m.lessons.length} lessons{m.hasExam ? ' · exam' : ''} · {m.progress.stepsDone}/{m.progress.stepsTotal} steps
            </p>
          </div>
          <StatusChip tone={STATE_CHIP[m.progress.state].tone} className="shrink-0">{STATE_CHIP[m.progress.state].label}</StatusChip>
        </div>
      </Link>
      {showReview && (
        <Link href={reviewHref}
              className={`flex items-center gap-1.5 border-t px-4 py-2.5 text-sm font-medium text-link hover:bg-muted ${TAP_ALWAYS}`}>
          <Eye className="size-4" aria-hidden="true" /> Review exam answers
        </Link>
      )}
      {m.progress.state === 'complete' && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-2.5 text-xs">
          <span className="text-muted-foreground">
            {m.completedAt ? <>Completed {fmtTs(m.completedAt)}</> : 'Completed'}
            {m.dueAt && (
              <span className={m.recertState === 'overdue' ? 'ml-2 font-medium text-danger-fg'
                : m.recertState === 'due_soon' ? 'ml-2 font-medium text-warning-fg' : 'ml-2 text-muted-foreground'}>
                {' · '}
                {m.recertState === 'overdue'
                  ? 'Refresher overdue'
                  : m.recertState === 'due_soon'
                    ? `Refresher due in ${Math.max(0, daysUntil(m.dueAt, nowMs))} day${daysUntil(m.dueAt, nowMs) === 1 ? '' : 's'}`
                    : `Next due ${fmtTs(m.dueAt)}`}
                {m.cadenceSource && m.cadenceSource !== 'module' && (
                  <span className="ml-1 text-muted-foreground">· {m.cadenceSource === 'client' ? 'client' : 'site'} cadence</span>
                )}
              </span>
            )}
          </span>
          {!previewAs && <RetakeButton moduleId={m.id} title={m.title} scope={m.refresher_scope} hasExam={m.hasExam} />}
        </div>
      )}
    </div>
  )
}

// What a retake resets, mirroring reopen_training_module: an exam-only refresher keeps the lessons, and it
// degrades to a full retake on a module with no exam. Acknowledgement lessons are never reset.
function retakeDescription(title: string, scope: GuardModuleView['refresher_scope'], hasExam: boolean): string {
  const kept = 'Your past completion stays in My records.'
  if (scope === 'exam_only' && hasExam) return `Your exam for “${title}” starts again. Your lessons stay done. ${kept}`
  return `Your lessons${hasExam ? ' and exam' : ''} for “${title}” start again. Signed acknowledgements are kept. ${kept}`
}

function RetakeButton({ moduleId, title, scope, hasExam }: { moduleId: string; title: string; scope: GuardModuleView['refresher_scope']; hasExam: boolean }) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const [confirming, setConfirming] = useState(false)
  const onRetake = () => {
    startTransition(async () => {
      // retakeModule reopens a module in several steps, so a returned failure may follow a
      // partial write: repaint on every path, success included (retakeModule revalidates nothing).
      let repaint = false
      try {
        const res = await retakeModule(moduleId)
        // The server answered: every result below repaints, so an owed refresh from an earlier rejected retake is covered;
        // this only clears its toast / armed retry.
        noteServerReached()
        setConfirming(false)
        if (!res.ok) toast.error(res.error)
        repaint = true
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:retake')
        setConfirming(false)
        toast.error(actionFailureText(e, 'Retake failed — check your connection and try again. The module may already be reopened.'))
        repaint = !isSignedOutRejection(e) // signed out: a re-read is a session-less GET to /login (#2066)
      } finally {
        // Awaited inside the transition: `pending` disables the dialog's Retake until the refresh is decided.
        if (repaint) await safeRefresh()
      }
    })
  }
  return (
    <>
      <Button type="button" variant="outline" className={TAP_ALWAYS} onClick={() => setConfirming(true)}>
        <RotateCcw className="size-4" aria-hidden="true" /> Retake
      </Button>
      <ConfirmActionDialog
        open={confirming}
        onOpenChange={(open) => { if (!pending) setConfirming(open) }}
        title="Retake this module?"
        description={retakeDescription(title, scope, hasExam)}
        confirmLabel="Retake"
        pendingLabel="Restarting…"
        pending={pending}
        onConfirm={onRetake}
      />
    </>
  )
}

function CurriculumSection({ block, withAs, previewAs, canDownloadCertificate, nowMs }: { block: GuardCurriculumBlock; withAs: (href: string) => string; previewAs?: string; canDownloadCertificate: boolean; nowMs: number }) {
  const required = block.modules.filter((m) => m.is_required)
  const supplementary = block.modules.filter((m) => !m.is_required)
  // The track finished the moment its LAST required module did — the per-module
  // dates are already on the page, so derive rather than re-query.
  const finishedAt = required.reduce<string | null>(
    (acc, m) => (m.completedAt && (!acc || m.completedAt > acc) ? m.completedAt : acc), null,
  )
  return (
    <section className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <h2 className="min-w-0 break-words text-base font-semibold text-foreground">{block.name}</h2>
        <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">{block.overallPct}%</span>
      </div>
      {required.length === 0 && (
        <p className="text-xs text-muted-foreground">Optional track — not required to complete onboarding.</p>
      )}
      {required.length > 0 && (
        <div className="space-y-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">Required</h3>
            <p className="text-xs text-muted-foreground">Complete all of these to finish this track.</p>
          </div>
          {block.requiredComplete && (
            canDownloadCertificate ? (
              <CertificateLink
                scope="curriculum"
                id={block.curriculumId}
                previewAs={previewAs}
                subjectName={block.name}
                variant="prominent"
                className="mb-2"
              />
            ) : (
              <CompletionBadge
                variant="prominent"
                label={finishedAt ? `Track complete — finished ${fmtTs(finishedAt)}` : 'Track complete'}
                detail="You've finished every required module here. Your certificate is issued by the office — ask HR if you need a copy."
                className="mb-2"
              />
            )
          )}
          {required.map((m) => <ModuleCard key={m.id} m={m} withAs={withAs} previewAs={previewAs} nowMs={nowMs} />)}
        </div>
      )}
      {supplementary.length > 0 && (
        <div className="space-y-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">Supplementary</h3>
            <p className="text-xs text-muted-foreground">Post-specific modules — optional, study the ones for your assignment.</p>
          </div>
          {supplementary.map((m) => <ModuleCard key={m.id} m={m} withAs={withAs} previewAs={previewAs} nowMs={nowMs} />)}
        </div>
      )}
    </section>
  )
}

// `today` / `nowMs` — server-computed (todayPHT() / Date.now() in page.tsx). Never
// derive from the device clock here, or a skewed guard phone can disagree with
// the server HTML and fail hydration.
export function PortalHome({ home, previewAs, today, nowMs }: { home: GuardPortalHome; previewAs?: string; today: string; nowMs: number }) {
  const { identity, employmentHistory, curricula, overallPct, continueLessonId, continueExamModuleId, isAdmin } = home
  const allModules = curricula.flatMap((b) => b.modules)
  const overdueCount = allModules.filter((m) => m.recertState === 'overdue').length
  const dueSoonCount = allModules.filter((m) => m.recertState === 'due_soon').length
  // In preview, carry ?as= through every in-portal link so navigation stays read-only.
  const withAs = (href: string) => (previewAs ? `${href}?as=${previewAs}` : href)
  const continueHref = continueLessonId
    ? withAs(`/dashboard/training/lesson/${continueLessonId}`)
    : continueExamModuleId ? withAs(`/dashboard/training/exam/${continueExamModuleId}`) : null
  return (
    <div className="space-y-6">
      {previewAs && (
        <div className="flex items-center gap-2 rounded-xl border border-warning-border bg-warning-surface px-4 py-2.5 text-sm text-warning-fg">
          <Eye className="size-4 shrink-0" aria-hidden="true" />
          <span><span className="font-semibold">Preview — read only.</span> Viewing as {identity.fullName}.</span>
        </div>
      )}
      <PageHeading
        title="My training"
        caption={`${overallPct}% of your required training done`}
        action={continueHref ? (
          <Button asChild className={TAP_ALWAYS}>
            {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
            <Link href={continueHref}>{continueLessonId ? 'Continue' : 'Take exam'}</Link>
          </Button>
        ) : undefined}
      />

      {(overdueCount > 0 || dueSoonCount > 0) && (
        <div className={`flex items-start gap-3 rounded-2xl border p-4 ${
          overdueCount > 0 ? 'border-danger-fg/30 bg-danger-bg' : 'border-warning-border bg-warning-surface'}`}>
          <RotateCcw className={`mt-0.5 size-5 shrink-0 ${overdueCount > 0 ? 'text-danger-fg' : 'text-warning-icon'}`} aria-hidden="true" />
          <div className="text-sm">
            <p className={`font-semibold ${overdueCount > 0 ? 'text-danger-fg' : 'text-warning-fg-strong'}`}>
              {overdueCount > 0
                ? `${overdueCount} module${overdueCount === 1 ? ' needs' : 's need'} re-certifying${dueSoonCount > 0 ? `, ${dueSoonCount} due soon` : ''}`
                : `${dueSoonCount} module${dueSoonCount === 1 ? '' : 's'} due for a refresher soon`}
            </p>
            <p className={overdueCount > 0 ? 'text-danger-fg' : 'text-warning-fg'}>
              Open the module below and tap <span className="font-medium">Retake</span> to renew it.
            </p>
          </div>
        </div>
      )}
      <section className="space-y-3 rounded-2xl border bg-card p-5">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-foreground">Overall progress</h2>
          <span className="text-sm font-semibold tabular-nums text-foreground">{overallPct}%</span>
        </div>
        <Progress value={overallPct} aria-valuenow={overallPct} aria-valuetext={`${overallPct}% complete`} aria-label="Overall training progress" />
      </section>

      <section className="space-y-3 rounded-2xl border bg-card p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="font-mono text-xs text-muted-foreground">{identity.guardCode ?? '—'}</p>
            <h2 className="break-words text-xl font-semibold text-foreground">{identity.fullName}</h2>
            <p className="break-words text-sm text-muted-foreground">{identity.position ?? '—'}{identity.detachmentName ? ` · ${identity.detachmentName}` : ''}</p>
          </div>
          <EmployeeStatusPill status={identity.status} />
        </div>
        <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
          <div><dt className="text-muted-foreground">Hired</dt><dd className="font-medium tabular-nums">{fmtDate(identity.startDate)}</dd></div>
          <div><dt className="text-muted-foreground">Tenure</dt><dd className="font-medium tabular-nums">{tenureFrom(identity.startDate, today) ?? '—'}</dd></div>
          <div><dt className="text-muted-foreground">Supervisor</dt><dd className="break-words font-medium">{identity.supervisorName ?? '—'}</dd></div>
        </dl>
        {employmentHistory.hasPrior && (
          <div className="border-t pt-3">
            <EmploymentHistoryList history={employmentHistory} today={today} />
          </div>
        )}
      </section>

      <div className="space-y-6">
        {curricula.length === 0 ? (
          <div className="rounded-xl border border-dashed bg-muted p-5 text-center">
            <p className="text-sm font-medium text-foreground">Your training isn&apos;t ready yet</p>
            <p className="mt-1 text-sm text-muted-foreground">No modules have been published for your assigned training yet. You&apos;ll be able to start here once HR publishes them — check back soon.</p>
          </div>
        ) : (
          curricula.map((block) => <CurriculumSection key={block.curriculumId} block={block} withAs={withAs} previewAs={previewAs} canDownloadCertificate={isAdmin} nowMs={nowMs} />)
        )}
        <div className="pt-2">
          <Link href={withAs('/dashboard/training/records')} className={`inline-flex items-center text-sm font-medium text-link hover:underline ${TAP_ALWAYS}`}>My Records →</Link>
        </div>
      </div>
    </div>
  )
}
