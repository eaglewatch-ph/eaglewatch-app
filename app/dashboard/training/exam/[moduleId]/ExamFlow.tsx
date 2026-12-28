'use client'
import { useState, useRef, useEffect, useCallback, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  Volume2, Lightbulb, Clock, Eye, Check, X, ArrowLeft, ArrowRight, CheckCircle2, ChevronDown,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { PageHeading } from '@/components/ui/page-heading'
import { StatusChip } from '@/components/ui/status-chip'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { ModuleNav } from '../../ModuleNav'
import { TAP_ALWAYS, TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'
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
  // The "Submit with unanswered questions?" confirm. Only a manual Submit opens it: the countdown's auto-submit never does.
  const [confirmOpen, setConfirmOpen] = useState(false)
  // Which result button was pressed, so only its label shows the pending text. Null on a new result: it renders while the
  // submit transition is still pending, before anyone has clicked.
  const [resultAction, setResultAction] = useState<'retry' | 'review' | null>(null)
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
        setResultAction(null); setResult(res.data!); setPhase('result')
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
    setConfirmOpen(false) // a confirm left open by the previous attempt must not reopen on this one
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
          <div className="flex items-center gap-2 rounded-xl border border-warning-border bg-warning-surface px-4 py-2.5 text-sm text-warning-fg">
            <Eye className="size-4 shrink-0" aria-hidden="true" />
            <span><span className="font-semibold">Preview — read only.</span> Starting an exam is disabled.</span>
          </div>
        )}
        <PageHeading title={intro.moduleTitle} caption="Exam" />
        <div className="rounded-2xl border bg-card p-5 space-y-3 text-sm text-foreground">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5">
            <div className="flex items-baseline justify-between border-b pb-2">
              <dt className="text-muted-foreground">Questions</dt>
              <dd className="font-semibold tabular-nums text-foreground">{intro.drawCount}</dd>
            </div>
            <div className="flex items-baseline justify-between border-b pb-2">
              <dt className="text-muted-foreground">Pass score</dt>
              <dd className="font-semibold tabular-nums text-foreground">{intro.passPct}%</dd>
            </div>
            <div className="flex items-baseline justify-between">
              <dt className="text-muted-foreground">Time limit</dt>
              <dd className="font-semibold tabular-nums text-foreground">{intro.timeLimitSeconds ? fmtClock(intro.timeLimitSeconds) : 'None'}</dd>
            </div>
            {intro.preview && (
              <div className="flex items-baseline justify-between">
                <dt className="text-muted-foreground">Bank size</dt>
                <dd className="font-semibold tabular-nums text-foreground">{intro.questionBankSize}</dd>
              </div>
            )}
          </dl>
          {intro.passed
            ? <p className="flex items-center gap-2 rounded-lg bg-success-bg px-3 py-2 font-medium text-success-fg"><CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />Passed{intro.bestScorePct != null ? ` · best ${intro.bestScorePct}%` : ''}. You may retake to improve.</p>
            : !intro.lessonsComplete
              ? <p className="rounded-lg bg-warning-bg px-3 py-2 font-medium text-warning-fg">Finish all lessons in this module to unlock the exam.</p>
              : intro.bestScorePct != null
                ? <p className="rounded-lg bg-muted px-3 py-2 text-muted-foreground">Last best: {intro.bestScorePct}%. Almost there — try again.</p>
                : null}
        </div>

        {intro.attempts.length > 0 && (
          <div className="rounded-2xl border bg-card p-4">
            <h2 className="mb-2 text-sm font-semibold text-foreground">Your attempts</h2>
            <ul className="divide-y text-sm">
              {intro.attempts.map((a, i) => (
                <li key={a.id} className="flex items-center justify-between gap-2 py-1.5">
                  <span className="text-muted-foreground">Attempt {intro.attempts.length - i}</span>
                  <span className="flex items-center gap-2 tabular-nums font-medium text-foreground">
                    {a.scorePct ?? '—'}%
                    <StatusChip tone={a.passed ? 'success' : 'neutral'}>{a.passed ? 'Passed' : 'Not passed'}</StatusChip>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {err && <p className="text-sm text-danger-fg" role="alert">{err}</p>}
        <div className="flex flex-wrap gap-2">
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
             className="inline-flex min-h-[44px] items-center rounded-lg border px-5 py-2 text-sm font-medium text-foreground hover:bg-muted">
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
    const blanks = draw.questions.flatMap((qq, i) => (answers[qq.id] ? [] : [i + 1]))
    const isLast = idx === total - 1
    const hintShown = Boolean(hintsShown[q.id])
    // Past 0:00 the answers are fixed: Submit (the retry) shows on every question and the inputs lock.
    const expired = remaining != null && remaining <= 0
    // A manual Submit with blanks asks first. The expired retry and the countdown's auto-submit call doSubmit directly.
    const requestSubmit = () => { if (blanks.length > 0) setConfirmOpen(true); else doSubmit() }
    const blankText = blanks.length === 1
      ? `1 question is not answered (question ${blanks[0]}).`
      : `${blanks.length} questions are not answered (questions ${blanks.join(', ')}).`
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between text-sm">
          <span className="font-medium text-muted-foreground tabular-nums">Question {idx + 1} of {total}</span>
          {remaining != null && (
            <span className={`inline-flex items-center gap-1 tabular-nums font-semibold ${remaining <= 30 ? 'text-danger-fg' : 'text-muted-foreground'}`} aria-live="polite">
              <Clock className="size-4" aria-hidden="true" /> {fmtClock(remaining)}
            </span>
          )}
        </div>
        {remaining != null && remaining > 0 && remaining < 60 && (
          <p role="status" className="text-sm font-medium text-warning-fg">Less than a minute left. The exam submits itself at 0:00.</p>
        )}
        <Progress value={total ? (answeredCount / total) * 100 : 0}
                  aria-label={`${answeredCount} of ${total} answered`} />
        <nav aria-label="Questions" className="flex flex-wrap gap-2">
          {draw.questions.map((qq, i) => (
            <button key={qq.id} type="button" onClick={() => setIdx(i)}
                    aria-label={`Question ${i + 1}, ${answers[qq.id] ? 'answered' : 'not answered'}`}
                    aria-current={i === idx ? 'step' : undefined}
                    className={`inline-flex items-center justify-center rounded-lg border text-sm font-medium tabular-nums ${TAP_ICON_ALWAYS} ${
                      answers[qq.id] ? 'border-primary bg-primary text-primary-foreground' : 'bg-card text-foreground hover:bg-muted'
                    } ${i === idx ? 'ring-2 ring-primary ring-offset-2' : ''}`}>
              {i + 1}
            </button>
          ))}
        </nav>

        <div key={q.id} className="exam-fade-in rounded-2xl border bg-card p-4 space-y-4">
          <div className="flex flex-col items-start gap-2 sm:flex-row sm:justify-between sm:gap-3">
            <p className="min-w-0 break-words text-base font-medium leading-relaxed text-foreground">{q.stem}</p>
            <button type="button" onClick={() => speakStem(q.stem, q.language)}
                    className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium text-foreground hover:bg-muted ${TAP_ALWAYS}`}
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
                       className={`flex ${TAP_ALWAYS} cursor-pointer items-center gap-3 rounded-xl border p-3 text-sm transition-colors ${selected ? 'border-primary bg-info-bg' : 'bg-card hover:bg-muted'}`}>
                  {/* tap-ok: the radio dot itself must stay a small size-4 circle —
                      the wrapping <label> above carries TAP_ALWAYS and is the real
                      44px answer-option row a thumb lands on. */}
                  <input type="radio" name={`q-${q.id}`} className="size-4 accent-primary" checked={selected} disabled={expired}
                         onChange={() => choose(q.id, opt.key)} />
                  <span className="text-foreground">{opt.text}</span>
                </label>
              )
            })}
          </fieldset>

          {q.hint && (
            <div className="border-t pt-3">
              <button type="button" onClick={() => setHintsShown((prev) => ({ ...prev, [q.id]: !prev[q.id] }))}
                      aria-expanded={hintShown} aria-controls={`hint-${q.id}`}
                      className="inline-flex min-h-[44px] items-center gap-1.5 text-sm font-medium text-link hover:underline">
                <Lightbulb className="size-4" aria-hidden="true" />
                {hintShown ? 'Hide hint' : 'Show hint'}
                <ChevronDown className={`size-4 transition-transform duration-200 motion-reduce:transition-none ${hintShown ? 'rotate-180' : ''}`} aria-hidden="true" />
              </button>
              <div id={`hint-${q.id}`} aria-hidden={!hintShown}
                   className={`grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none ${hintShown ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
                <div className="overflow-hidden">
                  <p className="mt-2 flex gap-2 rounded-lg bg-info-bg px-3 py-2 text-sm text-info-fg">
                    <Lightbulb className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <span>{q.hint}</span>
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>

        {err && <p className="text-sm text-danger-fg" role="alert">{err}</p>}
        <div className="flex items-center justify-between gap-2">
          <Button variant="outline" className="min-h-[44px]" onClick={() => setIdx((i) => Math.max(0, i - 1))} disabled={idx === 0}>
            <ArrowLeft className="size-4" aria-hidden="true" /> Back
          </Button>
          {isLast || expired
            ? <Button className="min-h-[44px]" onClick={expired ? doSubmit : requestSubmit} disabled={pending}>
                {pending ? 'Submitting…' : 'Submit exam'}
              </Button>
            : <Button className="min-h-[44px]" onClick={() => setIdx((i) => Math.min(total - 1, i + 1))}>
                Next <ArrowRight className="size-4" aria-hidden="true" />
              </Button>}
        </div>
        <p className="text-center text-sm text-muted-foreground">{answeredCount} of {total} answered · unanswered count as wrong</p>
        <ConfirmActionDialog
          open={confirmOpen && !expired}
          onOpenChange={setConfirmOpen}
          title="Submit with unanswered questions?"
          description={`${blankText} Unanswered questions count as wrong.`}
          confirmLabel="Submit anyway"
          cancelLabel="Keep answering"
          onConfirm={() => { setConfirmOpen(false); doSubmit() }}
        />
      </div>
    )
  }

  // ── RESULT ──
  if (phase === 'result' && result) {
    const canReview = result.passed
      ? result.showAnswersPolicy !== 'never'
      : result.showAnswersPolicy === 'always'
    // Try again reruns the intro's start; not offered in preview or while lessons are unfinished (the intro disables it then too).
    const canRetry = !result.passed && !readOnly && intro.lessonsComplete
    const firstLesson = intro.toc.steps.find((st) => st.type !== 'exam')
    return (
      <div className="space-y-5 text-center">
        <div className={`rounded-2xl border p-6 ${result.passed ? 'bg-success-bg' : 'bg-card'}`}>
          {result.passed && <CheckCircle2 className="mx-auto mb-2 size-10 text-success-fg" aria-hidden="true" />}
          <p className={`text-5xl font-bold tabular-nums ${result.passed ? 'text-success-fg' : 'text-foreground'}`}>{result.scorePct}%</p>
          <p className="mt-2 text-lg font-semibold text-foreground">{result.passed ? 'Passed!' : 'Almost there'}</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {result.correct} of {result.total} correct
            {!result.passed && ` · attempt ${result.attemptNumber}`}
          </p>
          {!result.passed && (
            <p className="mt-3 rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground">
              Review the module lessons, then try again. You&apos;ve got this.
            </p>
          )}
        </div>
        {err && <p className="text-sm text-danger-fg" role="alert">{err}</p>}
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:justify-center">
          {canRetry && (
            <Button className="min-h-[44px]" onClick={() => { setResultAction('retry'); beginExam() }} disabled={pending}>
              {pending && resultAction === 'retry' ? 'Starting…' : 'Try again'}
            </Button>
          )}
          {!result.passed && firstLesson && (
            <Link href={firstLesson.href}
                  className={`inline-flex items-center justify-center rounded-lg border px-5 py-2 text-sm font-medium text-foreground hover:bg-muted ${TAP_ALWAYS}`}>
              Review lessons
            </Link>
          )}
          {canReview && (
            <Button variant={result.passed ? 'default' : 'outline'} className="min-h-[44px]" onClick={() => { setResultAction('review'); openReview() }} disabled={pending}>
              {pending && resultAction === 'review' ? 'Loading…' : 'Review answers'}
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
          <p className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">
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
        <h1 className="text-lg font-semibold text-foreground">Answer review · {review.scorePct}%</h1>
        <ol className="space-y-3">
          {review.items.map((it, i) => (
            <li key={it.id} className="rounded-2xl border bg-card p-4 space-y-2">
              <p className="text-sm font-medium text-foreground">{i + 1}. {it.stem}</p>
              <ul className="space-y-1 text-sm">
                {it.options.map((opt) => {
                  const isCorrect = opt.key === it.correctKey
                  const isChosen = opt.key === it.chosenKey
                  return (
                    <li key={opt.key}
                        className={`flex items-center gap-2 rounded-lg px-3 py-2 ${isCorrect ? 'bg-success-bg text-success-fg' : isChosen ? 'bg-danger-bg text-danger-fg' : 'text-muted-foreground'}`}>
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
                <p className="whitespace-pre-line rounded-lg bg-info-bg px-3 py-2 text-sm text-info-fg"><span className="font-medium">Why: </span>{it.explanation}</p>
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
