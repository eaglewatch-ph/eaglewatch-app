import Link from 'next/link'
import { getGuardRecords, getGuardCertifications, getGuardCurriculumCertifications, getGuardEmploymentHistory, isAdminViewer } from '../loader'
import { CertificateLink } from '@/components/training/CertificateLink'
import { CompletionBadge } from '@/components/training/CompletionBadge'
import { EmploymentHistoryList } from '@/components/experience/EmploymentHistoryList'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

export const metadata = { title: 'Training Records' }


function fmtDay(d: string | null): string {
  if (!d) return '—'
  return new Date(d).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric' })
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
  const [rows, certs, curricula, employment] = await Promise.all([
    getGuardRecords(target),
    getGuardCertifications(target),
    getGuardCurriculumCertifications(target),
    getGuardEmploymentHistory(target),
  ])
  const previewAs = preview ? as : undefined
  const homeHref = preview ? `/dashboard/training?as=${as}` : '/dashboard/training'
  return (
    <div className="space-y-4">
      {preview && (
        <div className="flex items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm text-amber-800">
          <span aria-hidden="true">👁</span>
          <span><span className="font-semibold">Preview — read only.</span> Viewing this guard&apos;s records.</span>
        </div>
      )}
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold text-slate-900">My Records</h1>
        <Link href={homeHref} className={`inline-flex items-center text-sm font-medium text-indigo-600 hover:underline ${TAP_ALWAYS}`}>← Home</Link>
      </div>
      {employment && employment.history.employments.length > 0 && (
        <section className="rounded-xl border bg-white p-4">
          <EmploymentHistoryList
            history={employment.history}
            today={employment.today}
            heading="Service history"
          />
        </section>
      )}
      {curricula.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-slate-700">{isAdmin ? 'Curriculum certificates' : 'Completed tracks'}</h2>
          <ul className="space-y-2">
            {curricula.map((cu) => (
              <li key={cu.curriculumId} className="flex items-center justify-between gap-3 rounded-xl border bg-white p-4">
                <div className="min-w-0">
                  <p className="font-medium text-slate-900 truncate">{cu.name}</p>
                  <p className="text-xs text-slate-500">Completed {fmtDay(cu.completedAt)}</p>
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
      {certs.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-slate-700">{isAdmin ? 'Module certifications' : 'Completed modules'}</h2>
          <ul className="space-y-2">
            {certs.map((c) => (
              <li key={`${c.moduleId}-${c.cycle}`} className="rounded-xl border bg-white p-4">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-medium text-slate-900 truncate">{c.moduleTitle}</p>
                    <p className="text-xs text-slate-500">
                      {c.source === 'initial' ? 'Initial completion' : c.source === 'recert' ? 'Re-certification' : 'Retake'}
                      {c.cycle > 1 ? ` · cycle ${c.cycle}` : ''}
                      {c.dueAt ? ` · next due ${fmtDay(c.dueAt)}` : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {c.recertState === 'due_soon' && (
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-700">Due soon</span>
                    )}
                    {c.recertState === 'overdue' && (
                      <span className="rounded-full bg-orange-100 px-2 py-0.5 text-xs font-medium text-orange-700">Refresher due</span>
                    )}
                    <span className="text-xs tabular-nums text-slate-500">{fmtDay(c.completedAt)}</span>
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
          <h2 className="pt-2 text-sm font-semibold text-slate-700">Activity</h2>
        </section>
      )}
      {rows.length === 0
        ? <p className="text-sm text-slate-500">No training activity yet.</p>
        : (
          <ul className="space-y-2">
            {rows.map((r, i) => (
              <li key={`${r.kind}-${r.lessonId}-${i}`} className="rounded-xl border bg-white p-4">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-medium text-slate-900 truncate">{r.lessonTitle}</p>
                    <p className="text-xs text-slate-500">
                      {r.moduleTitle}
                      {r.kind === 'acknowledgement' && ' · acknowledged'}
                      {r.kind === 'lesson' && ' · completed'}
                      {r.kind === 'exam' && ` · exam ${r.passed ? 'passed' : 'failed'} · ${r.scorePct ?? '—'}%`}
                      {r.signatureText ? ` · signed "${r.signatureText}"` : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {r.kind === 'exam' && (
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${r.passed ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>
                        {r.passed ? 'Pass' : 'Fail'}
                      </span>
                    )}
                    <span className="text-xs tabular-nums text-slate-500"><PhtDateTime value={r.at} preset="medium" /></span>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
    </div>
  )
}
