'use client'
import { useState, useTransition, useEffect, useCallback, useRef } from 'react'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { Button } from '@/components/ui/button'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { EmployeeSearchResult } from '@/lib/employee-search'
import {
  startKioskSession,
  endKioskSession,
  kioskLessonMediaUrl,
  kioskMarkLessonComplete,
  kioskSignAcknowledgement,
  kioskStartExam,
  kioskSubmitExam,
} from './actions'
import { getKioskModules, type KioskModule } from './loader-actions'
import type { ExamDrawResult, ExamSubmitResult } from '@/types/training'
import { openPendingTab } from '@/lib/ui/new-tab-fallback'
import { actionFailureText } from '@/lib/ui/failure-text'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'

const PLAY_FAILED = 'Could not open the lesson. Try again.'

// EmployeePicker.onChange passes EmployeeSearchResult | null
// EmployeeSearchResult has: id, full_name, guard_code, photo_url, status, detachment_id, detachment_name, position
type Picked = { id: string; full_name: string; guard_code: string | null; detachment_name: string | null }

export default function KioskStation() {
  const [session, setSession] = useState<{ id: string; guard: Picked } | null>(null)
  const [picked, setPicked] = useState<Picked | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [pending, start] = useTransition()

  function handlePick(emp: EmployeeSearchResult | null) {
    setPicked(emp ? { id: emp.id, full_name: emp.full_name, guard_code: emp.guard_code ?? null, detachment_name: emp.detachment_name ?? null } : null)
  }

  function begin() {
    if (!picked) return
    setErr(null)
    start(async () => {
      const r = await startKioskSession(picked.id)
      if (r.ok && r.data) {
        setSession({ id: r.data.sessionId, guard: picked })
      } else {
        setErr(r.ok ? 'Could not start session.' : r.error)
      }
    })
  }

  function finish() {
    if (!session) return
    start(async () => {
      await endKioskSession(session.id)
      setSession(null)
      setPicked(null)
    })
  }

  if (!session) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-5 px-6">
        <header>
          <h1 className="text-2xl font-bold text-indigo-600">Training kiosk</h1>
          <p className="text-sm text-slate-600">Pick a guard to begin their training session.</p>
        </header>
        <EmployeePicker
          name="kiosk_employee"
          placeholder="Search guard by name or code…"
          onChange={handlePick}
          recentKey="kiosk"
          autoFocus
        />
        {err && <p className="text-sm text-red-600">{err}</p>}
        <Button
          onClick={begin}
          disabled={!picked || pending}
          className={cn('py-6 text-lg', TAP_ALWAYS)}
        >
          {pending ? 'Starting…' : picked ? `Start session for ${picked.full_name}` : 'Select a guard'}
        </Button>
      </main>
    )
  }

  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col gap-4 px-6 py-6">
      <header className="flex items-center justify-between border-b pb-3">
        <div>
          <p className="text-xs uppercase tracking-wide text-slate-500">Supervised session</p>
          <h1 className="text-xl font-semibold">
            {session.guard.full_name}
            {session.guard.guard_code ? ` · ${session.guard.guard_code}` : ''}
          </h1>
          {session.guard.detachment_name && (
            <p className="text-sm text-slate-500">{session.guard.detachment_name}</p>
          )}
        </div>
        <Button variant="outline" onClick={finish} disabled={pending} className={cn(TAP_ALWAYS)}>
          End session
        </Button>
      </header>
      <KioskSessionBody sessionId={session.id} />
    </main>
  )
}

// ─── Session body: module/lesson list + exam confirm/runner ─────────────────

function KioskSessionBody({ sessionId }: { sessionId: string }) {
  const [modules, setModules] = useState<KioskModule[]>([])
  const [examConfirm, setExamConfirm] = useState<{ examId: string } | null>(null)
  const [exam, setExam] = useState<ExamDrawResult | null>(null)
  const [examResult, setExamResult] = useState<ExamSubmitResult | null>(null)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  // The kiosk route mounts no Toaster, so a lesson the browser would not open (or could not be signed) is shown inline, next to its row.
  const [lessonNote, setLessonNote] = useState<{ lessonId: string; url?: string; error?: string } | null>(null)
  const playSeq = useRef(0) // the newest Open tap: an older, slower request must not put its link or error back after a newer tap cleared it
  const [pending, start] = useTransition()

  const reload = useCallback(() => {
    start(async () => {
      const r = await getKioskModules(sessionId)
      if (r.ok && r.data) {
        setModules(r.data)
        setLoadErr(null)
      } else if (!r.ok) {
        setLoadErr(r.error)
      }
    })
  }, [sessionId])

  useEffect(() => { reload() }, [reload])

  async function play(lessonId: string) {
    const mine = ++playSeq.current
    const note = (n: { lessonId: string; url?: string; error?: string }) => { if (mine === playSeq.current) setLessonNote(n) }
    setLessonNote(null)
    const tab = openPendingTab() // inside the tap, before the signing call (a late window.open is dropped by the pop-up blocker)
    try {
      const r = await kioskLessonMediaUrl(sessionId, lessonId)
      if (!r.ok || !r.data) return note({ lessonId, error: PLAY_FAILED })
      // A tab the browser still refuses falls back to an inline link: a fresh tap on it opens the lesson.
      if (!tab.show(r.data.url, PLAY_FAILED, 'file')) note({ lessonId, url: r.data.url })
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'kiosk:lesson-media-url')
      note({ lessonId, error: actionFailureText(e, PLAY_FAILED) })
    } finally { tab.cancel() }
  }

  function complete(lessonId: string, isAck: boolean) {
    start(async () => {
      let sig: string | null = null
      if (isAck && typeof window !== 'undefined') {
        const typed = window.prompt('Guard: type your full name to acknowledge')
        sig = typed?.trim() || null
      }
      const r = isAck
        ? await kioskSignAcknowledgement(sessionId, lessonId, sig)
        : await kioskMarkLessonComplete(sessionId, lessonId)
      if (r.ok) reload()
    })
  }

  function confirmExam() {
    if (!examConfirm) return
    const examId = examConfirm.examId
    setExamConfirm(null)
    setExamResult(null)
    start(async () => {
      const drawn = await kioskStartExam(sessionId, examId)
      if (drawn.ok && drawn.data) {
        setExam(drawn.data)
      }
    })
  }

  if (exam) {
    return (
      <KioskExamRunner
        sessionId={sessionId}
        exam={exam}
        onDone={(res) => { setExam(null); setExamResult(res); reload() }}
        onCancel={() => setExam(null)}
      />
    )
  }

  return (
    <section className="flex flex-col gap-4">
      {loadErr && (
        <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-700">
          {loadErr}
        </div>
      )}
      {examResult && (
        <div className={`rounded-lg border p-4 ${examResult.passed ? 'border-green-300 bg-green-50' : 'border-amber-300 bg-amber-50'}`}>
          <p className="font-semibold">
            {examResult.passed ? 'Passed' : 'Not yet'} — {examResult.scorePct}% ({examResult.correct}/{examResult.total})
          </p>
          {!examResult.passed && (
            <p className="mt-1 text-sm text-slate-600">The guard may retake the exam after reviewing the lessons.</p>
          )}
        </div>
      )}
      {modules.length === 0 && !loadErr && !pending && (
        <p className="text-sm text-slate-500">No published modules in the default curriculum.</p>
      )}
      {modules.map((m) => (
        <article key={m.id} className="rounded-lg border bg-white p-4 shadow-sm">
          <h2 className="font-semibold text-slate-800">
            {m.title}
            {m.isRequired && (
              <span className="ml-2 text-xs font-medium text-amber-600">Required</span>
            )}
          </h2>
          <ul className="mt-3 flex flex-col gap-2">
            {m.lessons.map((l) => (
              <li key={l.id} className="flex flex-wrap items-center justify-between gap-2">
                <span className={`text-sm ${l.done ? 'text-slate-400 line-through' : 'text-slate-700'}`}>
                  {l.title}
                  {l.type === 'acknowledgement' && (
                    <span className="ml-1.5 text-[10px] font-medium uppercase tracking-wide text-slate-400">ack</span>
                  )}
                </span>
                <span className="flex shrink-0 gap-2">
                  {l.type !== 'acknowledgement' && (
                    <Button size="sm" variant="ghost" onClick={() => play(l.id)} className={cn(TAP_ALWAYS)}>
                      Open
                    </Button>
                  )}
                  {!l.done && (
                    <Button
                      size="sm"
                      onClick={() => complete(l.id, l.type === 'acknowledgement')}
                      disabled={pending}
                      className={cn(TAP_ALWAYS)}
                    >
                      {l.type === 'acknowledgement' ? 'Acknowledge' : 'Mark done'}
                    </Button>
                  )}
                  {l.done && (
                    <span className="text-xs text-green-600 font-medium px-2">Done ✓</span>
                  )}
                </span>
                {lessonNote?.lessonId === l.id && lessonNote.url && (
                  <a className={cn(TAP_ALWAYS, 'inline-flex w-full items-center justify-end text-sm underline')} href={lessonNote.url} target="_blank" rel="noopener">Open lesson</a>
                )}
                {lessonNote?.lessonId === l.id && lessonNote.error && (
                  <p role="alert" className="w-full text-right text-sm text-red-600">{lessonNote.error}</p>
                )}
              </li>
            ))}
          </ul>
          {m.exam && (
            <div className="mt-3 border-t pt-3">
              {m.exam.passed ? (
                <p className="text-sm font-medium text-green-600">Exam passed ✓</p>
              ) : (
                <Button
                  onClick={() => setExamConfirm({ examId: m.exam!.id })}
                  disabled={pending}
                  className={cn(TAP_ALWAYS)}
                >
                  Start supervised exam
                </Button>
              )}
            </div>
          )}
        </article>
      ))}

      {/* Supervision confirm dialog */}
      {examConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6">
          <div className="w-full max-w-sm rounded-lg bg-white p-5 shadow-xl">
            <h3 className="font-semibold text-slate-800">Confirm supervision</h3>
            <p className="mt-1 text-sm text-slate-600">
              By starting this exam you confirm you are supervising it. Your name is recorded with the attempt.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="outline" onClick={() => setExamConfirm(null)} className={cn(TAP_ALWAYS)}>
                Cancel
              </Button>
              <Button onClick={confirmExam} className={cn(TAP_ALWAYS)}>
                I&apos;m supervising — start
              </Button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

// ─── Exam runner ─────────────────────────────────────────────────────────────

function KioskExamRunner({
  sessionId,
  exam,
  onDone,
  onCancel,
}: {
  sessionId: string
  exam: ExamDrawResult
  onDone: (r: ExamSubmitResult) => void
  onCancel: () => void
}) {
  const [idx, setIdx] = useState(0)
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [submitErr, setSubmitErr] = useState<string | null>(null)
  const [pending, start] = useTransition()
  // clock-render-ok: only mounts after kioskStartExam() resolves (exam starts null) — never during SSR/first hydration.
  const [startedAt] = useState(() => Date.now())

  const questions = exam.questions
  const q = questions[idx]
  // Guard against empty question list
  if (!q) {
    return (
      <section className="flex flex-col gap-4">
        <p className="text-sm text-red-600">No questions available for this exam.</p>
        <Button variant="outline" onClick={onCancel} className={cn(TAP_ALWAYS)}>Back</Button>
      </section>
    )
  }

  const chosen = answers[q.id]
  const allAnswered = questions.every((question) => answers[question.id] !== undefined)

  function choose(key: string) {
    setAnswers((a) => ({ ...a, [q.id]: key }))
  }

  function next() {
    if (idx < questions.length - 1) setIdx(idx + 1)
  }

  function back() {
    if (idx > 0) setIdx(idx - 1)
  }

  function submit() {
    setSubmitErr(null)
    start(async () => {
      const secs = Math.round((Date.now() - startedAt) / 1000)
      const r = await kioskSubmitExam(sessionId, exam.attemptId, answers, secs)
      if (r.ok && r.data) {
        onDone(r.data)
      } else if (!r.ok) {
        setSubmitErr(r.error)
      }
    })
  }

  const answeredCount = Object.keys(answers).length

  return (
    <section className="flex flex-col gap-4">
      {/* Progress header */}
      <div className="flex items-center justify-between text-sm text-slate-500">
        <span>Question {idx + 1} of {questions.length}</span>
        <div className="flex items-center gap-3">
          <span className="text-xs text-slate-400">{answeredCount}/{questions.length} answered</span>
          <Button variant="ghost" size="sm" onClick={onCancel} className={cn(TAP_ALWAYS)}>
            Exit exam
          </Button>
        </div>
      </div>

      {/* Progress bar */}
      <div className="h-1.5 w-full rounded-full bg-slate-200">
        <div
          className="h-1.5 rounded-full bg-indigo-500 transition-all"
          style={{ width: `${((idx + 1) / questions.length) * 100}%` }}
        />
      </div>

      {/* Question stem */}
      <p className="text-lg font-medium text-slate-800">{q.stem}</p>

      {/* Options */}
      <div className="flex flex-col gap-2">
        {(q.options ?? []).map((opt) => (
          <button
            key={opt.key}
            onClick={() => choose(opt.key)}
            className={cn(
              `rounded-lg border p-3 text-left transition-colors ${
                chosen === opt.key
                  ? 'border-indigo-500 bg-indigo-50 text-indigo-900'
                  : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50'
              }`,
              TAP_ALWAYS
            )}
          >
            <span className="mr-2 font-semibold">{opt.key}.</span>
            {opt.text}
          </button>
        ))}
      </div>

      {submitErr && (
        <p className="text-sm text-red-600">{submitErr}</p>
      )}

      {/* Navigation */}
      <div className="mt-2 flex justify-between">
        <Button variant="outline" onClick={back} disabled={idx === 0} className={cn(TAP_ALWAYS)}>
          Back
        </Button>
        {idx < questions.length - 1 ? (
          <Button onClick={next} disabled={!chosen} className={cn(TAP_ALWAYS)}>
            Next
          </Button>
        ) : (
          <Button
            onClick={submit}
            disabled={pending || !allAnswered}
            className={cn(TAP_ALWAYS)}
          >
            {pending ? 'Submitting…' : 'Submit exam'}
          </Button>
        )}
      </div>

      {/* Unanswered warning on last question */}
      {idx === questions.length - 1 && !allAnswered && (
        <p className="text-center text-xs text-amber-600">
          {questions.length - answeredCount} question{questions.length - answeredCount !== 1 ? 's' : ''} still unanswered — go back to answer them before submitting.
        </p>
      )}
    </section>
  )
}
