'use client'
import { useState, useRef, useEffect, useCallback, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import {
  Volume2, Lightbulb, Clock, Eye, Check, X, ArrowLeft, ArrowRight, CheckCircle2, ChevronDown,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { ModuleNav } from '../../ModuleNav'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { startExamAttempt, submitExamAttempt, getExamReview } from '../actions'
import type { ExamIntro, ExamDrawResult, ExamSubmitResult, ExamReviewResult } from '@/types/training'
import { readStorageJson, writeStorageJson, removeStorage } from '@/lib/safe-storage'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type Phase = 'intro' | 'running' | 'result' | 'review'

function speechLang(language: string | null): string {
  const l = (language ?? '').toLowerCase()
  if (l.startsWith('tl') || l.startsWith('fil') || l.includes('tagalog')) return 'fil-PH'
  return 'en-PH'
}

function fmtClock(s: number): string {
  const m = Math.floor(s / 60), sec = s % 60
  return `${m}:${String(sec).padStart(2, '0')}`
}

export function ExamFlow({ intro, previewAs, autoReview }: { intro: ExamIntro; previewAs?: string; autoReview?: boolean }) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const readOnly = Boolean(previewAs)
  const [phase, setPhase] = useState<Phase>('intro')
  const [pending, start] = useTransition()
  const [err, setErr] = useState<string | null>(null)
  // The most recent passing attempt — lets a guard re-open answer review after
  // passing (from the intro's "Review answers" button or a ?review=1 deep-link)
  // without taking a fresh attempt.
  const passingAttemptId = intro.attempts.find((a) => a.passed)?.id ?? null
  const autoReviewedRef = useRef(false)

  const [draw, setDraw] = useState<ExamDrawResult | null>(null)
  const [idx, setIdx] = useState(0)
  const [answers, setAnswers] = useState<Record<string, string>>({})
  // Per-question hint reveal (advisory only; keyed by question id so it persists
  // when the guard navigates Back/Next within an attempt).
  const [hintsShown, setHintsShown] = useState<Record<string, boolean>>({})
  const [result, setResult] = useState<ExamSubmitResult | null>(null)
  const [review, setReview] = useState<ExamReviewResult | null>(null)
  const [remaining, setRemaining] = useState<number | null>(null)
  const startedRef = useRef<number>(0)
  const submittedRef = useRef(false)

  const lsKey = draw ? `exam-answers-${draw.attemptId}` : ''
  // In admin preview, keep ?as= on every "Back to training" so navigation stays read-only.
  const backHref = previewAs ? `/dashboard/training?as=${previewAs}` : '/dashboard/training'

  // ── read-aloud (cancel on unmount / question change) ──
  useEffect(() => () => { if (typeof window !== 'undefined') window.speechSynthesis?.cancel() }, [])
  useEffect(() => { if (typeof window !== 'undefined') window.speechSynthesis?.cancel() }, [idx])

  function speakStem(stem: string, language: string) {
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : null
    if (!synth) { setErr("Read-aloud isn't supported on this device."); return }
    synth.cancel()
    const u = new SpeechSynthesisUtterance(stem)
    u.lang = speechLang(language)
    synth.speak(u)
  }

  const doSubmit = useCallback(() => {
    if (!draw || submittedRef.current) return
    submittedRef.current = true
    const elapsed = Math.round((Date.now() - startedRef.current) / 1000)
    start(async () => {
      let repaint = false
      try {
        const res = await submitExamAttempt(draw.attemptId, answers, elapsed)
        // An ok revalidated the exam page; a returned error did not, so a refresh owed by an earlier rejected call runs after it.
        const refreshOwed = noteServerReached()
        if (!res.ok) { setErr(res.error); submittedRef.current = false; repaint = refreshOwed; return }
        if (lsKey) removeStorage(lsKey)
        setErr(null) // an earlier rejected try's failure text must not sit beside the score
        setResult(res.data!); setPhase('result')
      } catch (e) {
        // A rejected submit must release the latch, or Submit and the countdown's auto-submit stay dead for the attempt.
        submittedRef.current = false
        addBreadcrumbLazy('action.rejected', 'training:exam-submit')
        setErr(actionFailureText(e, 'Submitting your exam failed — check your connection and try again. It may already be submitted.'))
        repaint = !isSignedOutRejection(e) // signed out: a re-read is a session-less GET to /login (#2066)
      } finally {
        if (repaint) await safeRefresh()
      }
    })
  }, [draw, answers, lsKey, safeRefresh])

  // ── countdown ──
  useEffect(() => {
    if (phase !== 'running' || remaining == null) return
    if (remaining <= 0) { doSubmit(); return }
    const t = setTimeout(() => setRemaining((r) => (r == null ? r : r - 1)), 1000)
    return () => clearTimeout(t)
  }, [phase, remaining, doSubmit])

  // A submit that committed but lost its response: the recovery refresh brings the attempt back in intro.attempts.
  // Leave the running phase, or every retry answers "already submitted" while the answers are frozen.
  useEffect(() => {
    if (phase !== 'running' || !draw || !intro.attempts.some((a) => a.id === draw.attemptId)) return
    removeStorage(lsKey)
    setErr(null); setDraw(null); setPhase('intro')
  }, [phase, draw, intro.attempts, lsKey])

  function beginExam() {
    // A guard who acts first wins: no queued ?review=1 auto-review after this.
    autoReviewedRef.current = true
    setErr(null)
    start(async () => {
      let repaint = false
      try {
        const res = await startExamAttempt(intro.examId)
        // Starting revalidates nothing: a refresh owed by an earlier rejected call runs after it.
        repaint = noteServerReached()
        if (!res.ok) { setErr(res.error); return }
        const d = res.data!
        setDraw(d); setIdx(0); submittedRef.current = false
        startedRef.current = Date.now()
        setRemaining(d.timeLimitSeconds ?? null)
        // restore any locally-saved answers for this attempt
        // A guard whose browser blocks site data simply starts with a blank
        // answer sheet — the attempt itself lives server-side, so nothing is lost.
        const restored = readStorageJson<Record<string, string>>(`exam-answers-${d.attemptId}`, {})
        setAnswers(restored)
        setHintsShown({})
        setPhase('running')
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:exam-start')
        setErr(actionFailureText(e, 'Starting the exam failed — check your connection and try again.'))
        repaint = !isSignedOutRejection(e) // signed out: a re-read is a session-less GET to /login (#2066)
      } finally {
        if (repaint) await safeRefresh()
      }
    })
  }

  function choose(qid: string, key: string) {
    setAnswers((prev) => {
      const next = { ...prev, [qid]: key }
      if (lsKey) writeStorageJson(lsKey, next)
      return next
    })
  }

  const openReview = useCallback((attemptId?: string) => {
    const id = attemptId ?? draw?.attemptId
    if (!id) return
    setErr(null)
    start(async () => {
      let repaint = false
      try {
        const res = await getExamReview(id)
        // A read revalidates nothing: a refresh owed by an earlier rejected call runs after it.
        repaint = noteServerReached()
        if (!res.ok) { setErr(res.error); return }
        setReview(res.data!); setPhase('review')
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:exam-review')
        setErr(actionFailureText(e, 'Loading your answers failed — check your connection and try again.'))
        repaint = !isSignedOutRejection(e) // signed out: a re-read is a session-less GET to /login (#2066)
      } finally {
        if (repaint) await safeRefresh()
      }
    })
  }, [draw, safeRefresh])

  // ?review=1 deep-link (or the module card's "Review exam answers") → jump
  // straight to the passing attempt's answer review.
  useEffect(() => {
    if (!autoReview || autoReviewedRef.current || !passingAttemptId || phase !== 'intro') return
    // The deep link opens on page load: not before it has finished streaming
    // in (lib/ui/stream-settled.ts). A click on the review button never waits.
    // Cancelled if the guard moves on first (e.g. starts a retake, which leaves
    // 'intro'); the one-shot latch is set only when the review is dispatched.
    let cancelled = false
    void whenStreamSettled().then(() => {
      if (cancelled || autoReviewedRef.current) return
      autoReviewedRef.current = true
      openReview(passingAttemptId)
    })
    return () => { cancelled = true }
  }, [autoReview, passingAttemptId, phase, openReview])

  // ── INTRO ──
  if (phase === 'intro') {
    const examLink = previewAs ? `?as=${previewAs}` : ''
    return (
      <div className="space-y-5">
        <ModuleNav toc={intro.toc} currentTitle="Module exam" as={previewAs} />
        {readOnly && (
          <div className="flex items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm text-amber-800">
            <Eye className="size-4 shrink-0" aria-hidden="true" />
            <span><span className="font-semibold">Preview — read only.</span> Starting an exam is disabled.</span>
          </div>
        )}
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-slate-400">Exam</p>
          <h1 className="text-xl font-semibold text-slate-900">{intro.moduleTitle}</h1>
        </div>
        <div className="rounded-2xl border bg-white p-5 space-y-3 text-sm text-slate-700">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5">
            <div className="flex items-baseline justify-between border-b border-slate-100 pb-2">
              <dt className="text-slate-500">Questions</dt>
              <dd className="font-semibold tabular-nums text-slate-900">{intro.drawCount}</dd>
            </div>
            <div className="flex items-baseline justify-between border-b border-slate-100 pb-2">
              <dt className="text-slate-500">Pass score</dt>
              <dd className="font-semibold tabular-nums text-slate-900">{intro.passPct}%</dd>
            </div>
            <div className="flex items-baseline justify-between">
              <dt className="text-slate-500">Time limit</dt>
              <dd className="font-semibold tabular-nums text-slate-900">{intro.timeLimitSeconds ? fmtClock(intro.timeLimitSeconds) : 'None'}</dd>
            </div>
            {intro.preview && (
              <div className="flex items-baseline justify-between">
                <dt className="text-slate-500">Bank size</dt>
                <dd className="font-semibold tabular-nums text-slate-900">{intro.questionBankSize}</dd>
              </div>
            )}
          </dl>
          {intro.passed
            ? <p className="flex items-center gap-2 rounded-lg bg-emerald-50 px-3 py-2 font-medium text-emerald-700"><CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />Passed{intro.bestScorePct != null ? ` · best ${intro.bestScorePct}%` : ''}. You may retake to improve.</p>
            : !intro.lessonsComplete
              ? <p className="rounded-lg bg-amber-50 px-3 py-2 font-medium text-amber-700">Finish all lessons in this module to unlock the exam.</p>
              : intro.bestScorePct != null
                ? <p className="rounded-lg bg-slate-50 px-3 py-2 text-slate-600">Last best: {intro.bestScorePct}%. Almost there — try again.</p>
                : null}
        </div>

        {intro.attempts.length > 0 && (
          <div className="rounded-2xl border bg-white p-4">
            <h2 className="mb-2 text-sm font-semibold text-slate-700">Your attempts</h2>
            <ul className="divide-y divide-slate-100 text-sm">
              {intro.attempts.map((a, i) => (
                <li key={a.id} className="flex items-center justify-between py-1.5">
                  <span className="text-slate-500">Attempt {intro.attempts.length - i}</span>
                  <span className={`flex items-center gap-1.5 tabular-nums font-medium ${a.passed ? 'text-emerald-700' : 'text-slate-600'}`}>
                    {a.passed && <Check className="size-3.5" aria-hidden="true" />}
                    {a.scorePct ?? '—'}%{a.passed ? ' · Passed' : ''}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {err && <p className="text-sm text-red-600" role="alert">{err}</p>}
        <div className="flex flex-wrap gap-3">
          <Button className="min-h-[44px]" onClick={beginExam}
                  disabled={readOnly || pending || !intro.lessonsComplete}>
            {readOnly ? 'Read-only preview' : pending ? 'Starting…' : intro.passed ? 'Retake exam' : 'Start exam'}
          </Button>
          {intro.passed && passingAttemptId && (
            <Button variant="outline" className="min-h-[44px]" onClick={() => { autoReviewedRef.current = true; openReview(passingAttemptId) }} disabled={pending}>
              <Eye className="size-4" aria-hidden="true" /> {pending ? 'Loading…' : 'Review answers'}
            </Button>
          )}
          <a href={`/dashboard/training${examLink}`}
             className="inline-flex min-h-[44px] items-center rounded-lg border px-5 py-2 text-sm font-medium text-slate-600 hover:bg-slate-50">
            Back to training
          </a>
        </div>
      </div>
    )
  }

  // ── RUNNING ──
  if (phase === 'running' && draw) {
    const q = draw.questions[idx]
    const total = draw.questions.length
    const answeredCount = draw.questions.filter((qq) => answers[qq.id]).length
    const isLast = idx === total - 1
    const hintShown = Boolean(hintsShown[q.id])
    // Past 0:00 the answers are fixed: Submit (the retry) shows on every question and the inputs lock.
    const expired = remaining != null && remaining <= 0
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between text-sm">
          <span className="font-medium text-slate-600 tabular-nums">Question {idx + 1} of {total}</span>
          {remaining != null && (
            <span className={`inline-flex items-center gap-1 tabular-nums font-semibold ${remaining <= 30 ? 'text-red-600' : 'text-slate-500'}`} aria-live="polite">
              <Clock className="size-4" aria-hidden="true" /> {fmtClock(remaining)}
            </span>
          )}
        </div>
        <Progress value={total ? (answeredCount / total) * 100 : 0} indicatorClassName="bg-indigo-600"
                  aria-label={`${answeredCount} of ${total} answered`} />

        <div key={q.id} className="exam-fade-in rounded-2xl border bg-white p-4 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <p className="text-base font-medium leading-relaxed text-slate-900">{q.stem}</p>
            <button type="button" onClick={() => speakStem(q.stem, q.language)}
                    className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 text-xs font-medium text-slate-600 hover:bg-slate-50 ${TAP_ALWAYS}`}
                    aria-label="Read question aloud">
              <Volume2 className="size-4" aria-hidden="true" /> Listen
            </button>
          </div>
          <fieldset className="space-y-2">
            <legend className="sr-only">Choose one answer</legend>
            {q.options.map((opt) => {
              const selected = answers[q.id] === opt.key
              return (
                <label key={opt.key}
                       className={`flex ${TAP_ALWAYS} cursor-pointer items-center gap-3 rounded-xl border p-3 text-sm transition-colors ${selected ? 'border-indigo-600 bg-indigo-50' : 'border-slate-200 bg-white hover:border-indigo-300'}`}>
                  {/* tap-ok: the radio dot itself must stay a small size-4 circle —
                      the wrapping <label> above carries TAP_ALWAYS and is the real
                      44px answer-option row a thumb lands on. */}
                  <input type="radio" name={`q-${q.id}`} className="size-4 accent-indigo-600" checked={selected} disabled={expired}
                         onChange={() => choose(q.id, opt.key)} />
                  <span className="text-slate-800">{opt.text}</span>
                </label>
              )
            })}
          </fieldset>

          {q.hint && (
            <div className="border-t border-slate-100 pt-3">
              <button type="button" onClick={() => setHintsShown((prev) => ({ ...prev, [q.id]: !prev[q.id] }))}
                      aria-expanded={hintShown} aria-controls={`hint-${q.id}`}
                      className="inline-flex min-h-[44px] items-center gap-1.5 text-sm font-medium text-indigo-700 hover:text-indigo-900">
                <Lightbulb className="size-4" aria-hidden="true" />
                {hintShown ? 'Hide hint' : 'Show hint'}
                <ChevronDown className={`size-4 transition-transform duration-200 motion-reduce:transition-none ${hintShown ? 'rotate-180' : ''}`} aria-hidden="true" />
              </button>
              <div id={`hint-${q.id}`} aria-hidden={!hintShown}
                   className={`grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none ${hintShown ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
                <div className="overflow-hidden">
                  <p className="mt-2 flex gap-2 rounded-lg bg-indigo-50 px-3 py-2 text-sm text-indigo-900">
                    <Lightbulb className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <span>{q.hint}</span>
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>

        {err && <p className="text-sm text-red-600" role="alert">{err}</p>}
        <div className="flex items-center justify-between gap-3">
          <Button variant="outline" className="min-h-[44px]" onClick={() => setIdx((i) => Math.max(0, i - 1))} disabled={idx === 0}>
            <ArrowLeft className="size-4" aria-hidden="true" /> Back
          </Button>
          {isLast || expired
            ? <Button className="min-h-[44px]" onClick={doSubmit} disabled={pending}>
                {pending ? 'Submitting…' : 'Submit exam'}
              </Button>
            : <Button className="min-h-[44px]" onClick={() => setIdx((i) => Math.min(total - 1, i + 1))}>
                Next <ArrowRight className="size-4" aria-hidden="true" />
              </Button>}
        </div>
        <p className="text-center text-xs text-slate-400">{answeredCount} of {total} answered · unanswered count as wrong</p>
      </div>
    )
  }

  // ── RESULT ──
  if (phase === 'result' && result) {
    const canReview = result.passed
      ? result.showAnswersPolicy !== 'never'
      : result.showAnswersPolicy === 'always'
    return (
      <div className="space-y-5 text-center">
        <div className={`rounded-2xl border p-6 ${result.passed ? 'border-orange-200 bg-orange-50' : 'border-slate-200 bg-white'}`}>
          {result.passed && <CheckCircle2 className="mx-auto mb-2 size-10 text-orange-500" aria-hidden="true" />}
          <p className={`text-5xl font-bold tabular-nums ${result.passed ? 'text-orange-600' : 'text-slate-700'}`}>{result.scorePct}%</p>
          <p className="mt-2 text-lg font-semibold text-slate-900">{result.passed ? 'Passed!' : 'Almost there'}</p>
          <p className="mt-1 text-sm text-slate-600">
            {result.correct} of {result.total} correct
            {!result.passed && ` · attempt ${result.attemptNumber}`}
          </p>
          {!result.passed && (
            <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">
              Review the module lessons, then try again. You&apos;ve got this.
            </p>
          )}
        </div>
        {err && <p className="text-sm text-red-600" role="alert">{err}</p>}
        <div className="flex flex-wrap justify-center gap-3">
          {canReview && (
            <Button className="min-h-[44px]" onClick={() => openReview()} disabled={pending}>
              {pending ? 'Loading…' : 'Review answers'}
            </Button>
          )}
          <Button variant="outline" className="min-h-[44px]" onClick={() => router.push(backHref)}>
            Back to training
          </Button>
        </div>
      </div>
    )
  }

  // ── REVIEW ──
  if (phase === 'review' && review) {
    if (!review.allowed) {
      return (
        <div className="space-y-4">
          <p className="rounded-xl border bg-white p-4 text-sm text-slate-600">
            {review.reason === 'never'
              ? 'Answer review is turned off for this exam.'
              : 'Answers unlock after you pass. Review the lessons and try again.'}
          </p>
          <Button variant="outline" className="min-h-[44px]" onClick={() => router.push(backHref)}>Back to training</Button>
        </div>
      )
    }
    return (
      <div className="space-y-4">
        <ModuleNav toc={intro.toc} currentTitle="Module exam" as={previewAs} />
        <h1 className="text-lg font-semibold text-slate-900">Answer review · {review.scorePct}%</h1>
        <ol className="space-y-3">
          {review.items.map((it, i) => (
            <li key={it.id} className="rounded-2xl border bg-white p-4 space-y-2">
              <p className="text-sm font-medium text-slate-900">{i + 1}. {it.stem}</p>
              <ul className="space-y-1 text-sm">
                {it.options.map((opt) => {
                  const isCorrect = opt.key === it.correctKey
                  const isChosen = opt.key === it.chosenKey
                  return (
                    <li key={opt.key}
                        className={`flex items-center gap-2 rounded-lg px-3 py-2 ${isCorrect ? 'bg-emerald-50 text-emerald-800' : isChosen ? 'bg-red-50 text-red-700' : 'text-slate-600'}`}>
                      {isCorrect
                        ? <Check className="size-4 shrink-0" aria-hidden="true" />
                        : isChosen
                          ? <X className="size-4 shrink-0" aria-hidden="true" />
                          : <span className="size-4 shrink-0" aria-hidden="true" />}
                      <span>{opt.text}</span>
                      {isChosen && !isCorrect && <span className="ml-auto text-xs">your answer</span>}
                    </li>
                  )
                })}
              </ul>
              {it.explanation && (
                <p className="whitespace-pre-line rounded-lg bg-indigo-50 px-3 py-2 text-sm text-indigo-900"><span className="font-medium">Why: </span>{it.explanation}</p>
              )}
            </li>
          ))}
        </ol>
        <Button variant="outline" className="min-h-[44px]" onClick={() => router.push(backHref)}>Back to training</Button>
      </div>
    )
  }

  return null
}
