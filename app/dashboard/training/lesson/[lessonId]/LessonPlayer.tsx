'use client'
import { useState, useRef, useEffect, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { PageHeading } from '@/components/ui/page-heading'
import { Eye, Pause, Play, Square } from 'lucide-react'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { markLessonComplete, signAcknowledgement, getLessonMediaUrl } from '../../actions'
import type { GuardLessonView } from '@/types/training'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type Mode = 'listen' | 'watch' | 'read'

function youTubeEmbed(url: string): string | null {
  const m = url.match(/(?:youtu\.be\/|v=|embed\/)([\w-]{11})/)
  return m ? `https://www.youtube.com/embed/${m[1]}` : null
}

// Map a lesson's language tag to a BCP-47 voice locale for browser read-aloud.
function speechLang(language: string | null): string {
  const l = (language ?? '').toLowerCase()
  if (l.startsWith('tl') || l.startsWith('fil') || l.includes('tagalog')) return 'fil-PH'
  return 'en-PH'
}

export function LessonPlayer({ view, previewAs }: { view: GuardLessonView; previewAs?: string }) {
  const { lesson } = view
  const readOnly = Boolean(previewAs)   // admin previewing another guard — no writes
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const [pending, start] = useTransition()
  const [err, setErr] = useState<string | null>(null)
  const [played, setPlayed] = useState(view.completed)   // media gate satisfied
  const [mediaUrl, setMediaUrl] = useState<string | null>(null)
  const [signature, setSignature] = useState('')
  const [speaking, setSpeaking] = useState(false)
  const audioRef = useRef<HTMLAudioElement>(null)

  const defaultMode: Mode =
    lesson.type === 'video' ? 'watch' : lesson.type === 'guide' || lesson.type === 'acknowledgement' ? 'read' : 'listen'
  const [mode, setMode] = useState<Mode>(defaultMode)

  // Read-aloud (Listen on text guides) uses the browser SpeechSynthesis API (spec §15:
  // a v1 accessibility aid for low-literacy guards). Cancel on unmount + on leaving Listen.
  useEffect(() => {
    return () => { if (typeof window !== 'undefined' && window.speechSynthesis) window.speechSynthesis.cancel() }
  }, [])
  useEffect(() => {
    if (mode !== 'listen' && typeof window !== 'undefined' && window.speechSynthesis) {
      window.speechSynthesis.cancel(); setSpeaking(false)
    }
  }, [mode])

  function toggleReadAloud() {
    setErr(null)
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : null
    if (!synth) { setErr("Read-aloud isn't supported on this device. Please use Read."); return }
    if (synth.speaking && !synth.paused) { synth.pause(); setSpeaking(false); return }
    if (synth.paused) { synth.resume(); setSpeaking(true); return }
    const text = (lesson.guide_markdown ?? '').trim()
    if (!text) { setErr('Nothing to read aloud on this lesson.'); return }
    const u = new SpeechSynthesisUtterance(text)
    u.lang = speechLang(lesson.language)
    u.onend = () => setSpeaking(false)
    u.onerror = (e) => {
      setSpeaking(false)
      // 'canceled'/'interrupted' come from our own Stop/mode-switch — not real failures
      if (e.error !== 'canceled' && e.error !== 'interrupted') setErr('Read-aloud stopped unexpectedly.')
    }
    synth.cancel()
    synth.speak(u)
    setSpeaking(true)
  }

  function stopReadAloud() {
    if (typeof window !== 'undefined' && window.speechSynthesis) window.speechSynthesis.cancel()
    setSpeaking(false)
  }

  function loadMedia() {
    setErr(null)
    start(async () => {
      // Read-only: a rejection shows the neutral message and never refreshes or navigates
      // (nothing is written).
      try {
        const res = await getLessonMediaUrl(lesson.id)
        // A read revalidates nothing: a refresh owed by an earlier rejected save on this page runs now.
        if (noteServerReached()) await safeRefresh()
        if (!res.ok) { setErr(res.error); return }
        setMediaUrl(res.data!.url)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:lesson-media')
        setErr(actionFailureText(e, 'Load failed — check your connection and try again.'))
      }
    })
  }

  function complete() {
    setErr(null)
    start(async () => {
      let repaint = false
      try {
        const res = await markLessonComplete(lesson.id)
        // An ok revalidated the lesson page (push below); a returned error did not, so a refresh owed by an earlier
        // rejected call (it may have saved) runs after it.
        const refreshOwed = noteServerReached()
        if (!res.ok) { setErr(res.error); repaint = refreshOwed; return }
        // markLessonComplete revalidated the lesson page, so this push is the only router call
        // on success (no refresh) and Back/Forward stay fresh.
        router.push(view.nextHref)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:lesson-complete')
        setErr(actionFailureText(e, 'Saving your progress failed — check your connection and try again. It may already be saved.'))
        repaint = !isSignedOutRejection(e) // signed out: a re-read is a session-less GET to /login (#2066)
      } finally {
        // Awaited inside the transition: `pending` disables the Complete button until the probe is decided.
        if (repaint) await safeRefresh()
      }
    })
  }

  // A signature can be saved while its progress row failed (acknowledged, not completed): that
  // state stays retryable, so the lesson is only done once BOTH exist.
  const ackDone = view.acknowledged && view.completed

  function sign() {
    setErr(null)
    start(async () => {
      let repaint = false
      try {
        const res = await signAcknowledgement(lesson.id, lesson.ack_requires_signature ? signature : null)
        // The signature may be saved even though the progress write failed, so a returned
        // failure repaints (no push) — the page then shows the acknowledged state.
        noteServerReached() // a returned failure repaints below; an ok revalidated and pushes
        if (!res.ok) { setErr(res.error); repaint = true; return }
        // On success signAcknowledgement revalidated the lesson page: the push is the only
        // router call (see complete()).
        router.push(view.nextHref)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:lesson-sign')
        setErr(actionFailureText(e, 'Signing failed — check your connection and try again. Your signature may already be saved.'))
        repaint = !isSignedOutRejection(e) // signed out: a re-read is a session-less GET to /login and loses the typed signature (#2066)
      } finally {
        // Awaited inside the transition (`pending` locks Sign); the typed signature stays on screen.
        if (repaint) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      }
    })
  }

  const modes: Mode[] = lesson.type === 'acknowledgement' ? ['read']
    : lesson.type === 'guide' ? ['read', 'listen']
    : lesson.type === 'video' ? ['watch']
    : ['listen']

  // The watch-to-complete gate only applies to MEDIA lessons (audio/video). A text
  // guide is self-paced — reading is the consumption, so it's completable immediately.
  const needsMediaGate = lesson.type === 'audio' || lesson.type === 'video'
  const gateSatisfied = view.completed || !needsMediaGate || played
  // Says why "Mark complete" is not available yet (shown while the gate is not met, not in preview).
  const gateReason = readOnly || gateSatisfied ? null
    : lesson.type === 'video' ? (lesson.video_url ? 'Tick “I have watched this video” to continue.' : 'No video is available for this lesson yet. Tell your supervisor.')
    : 'Play the audio to the end to continue.'

  return (
    <div className="space-y-5">
      {readOnly && (
        <div className="flex items-center gap-2 rounded-xl border border-warning-border bg-warning-surface px-4 py-2.5 text-sm text-warning-fg">
          <Eye className="size-4 shrink-0" aria-hidden="true" />
          <span><span className="font-semibold">Preview — read only.</span> Completing and signing are disabled.</span>
        </div>
      )}
      <PageHeading title={lesson.title} />

      {modes.length > 1 && (
        <div className="inline-flex gap-2 rounded-lg border bg-card p-1 text-sm" role="group" aria-label="Lesson mode">
          {modes.map((md) => (
            <button key={md} type="button" onClick={() => setMode(md)} aria-pressed={mode === md}
              className={`inline-flex min-h-[44px] items-center rounded-md px-4 py-2 capitalize ${mode === md ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'}`}>
              {md}
            </button>
          ))}
        </div>
      )}

      <div className="rounded-2xl border bg-card p-4">
        {mode === 'read' && (
          <div className="prose prose-sm max-w-none whitespace-pre-wrap text-foreground">
            {lesson.type === 'acknowledgement' ? lesson.ack_text : lesson.guide_markdown}
          </div>
        )}
        {mode === 'listen' && (
          lesson.type === 'audio'
            ? (mediaUrl
                ? <audio ref={audioRef} src={mediaUrl} controls className="w-full" aria-label={lesson.title} onEnded={() => setPlayed(true)} />
                : <Button variant="outline" onClick={loadMedia} disabled={pending} className={TAP_ALWAYS}>{pending ? 'Loading…' : 'Load audio'}</Button>)
            : (
              // text guide → browser read-aloud
              <div className="space-y-3">
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" onClick={toggleReadAloud} className="min-h-[44px]">
                    {speaking ? <Pause className="size-4" aria-hidden="true" /> : <Play className="size-4" aria-hidden="true" />}
                    {speaking ? 'Pause' : 'Listen'}
                  </Button>
                  {speaking && <Button variant="outline" onClick={stopReadAloud} className="min-h-[44px]"><Square className="size-4" aria-hidden="true" /> Stop</Button>}
                </div>
                <p className="text-xs text-muted-foreground">Read-aloud uses your device&apos;s voice. Switch to <span className="font-medium">Read</span> to follow along.</p>
              </div>
            )
        )}
        {mode === 'watch' && (() => {
          const embed = lesson.video_url ? youTubeEmbed(lesson.video_url) : null
          // Always render the "watched" checkbox for a video lesson — even when the
          // URL isn't an embeddable YouTube link — so the media gate can be satisfied
          // and the lesson is never permanently uncompletable.
          return (
            <div className="space-y-2">
              {embed ? (
                <div className="aspect-video w-full overflow-hidden rounded-lg">
                  <iframe className="h-full w-full" src={embed} title={lesson.title}
                          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowFullScreen />
                </div>
              ) : lesson.video_url ? (
                <p className="text-sm text-muted-foreground">
                  {/* tap-ok: inline prose link mid-sentence — forcing a 44px box
                      here would break the paragraph's flow. */}
                  This video can&apos;t play here. <a href={lesson.video_url} target="_blank" rel="noopener noreferrer" className="font-medium text-link underline">Open it in a new tab</a>, then check the box below.
                </p>
              ) : (
                <p className="text-sm text-muted-foreground">No video available.</p>
              )}
              {(embed || lesson.video_url) && (
                <label className={`flex items-center gap-2 text-sm text-foreground ${TAP_ALWAYS}`}>
                  {/* tap-ok: the checkbox itself must stay a small h-4 w-4 box —
                      the wrapping <label> above carries TAP_ALWAYS and is the
                      real 44px row a thumb lands on. */}
                  <input type="checkbox" className="h-4 w-4" checked={played} onChange={(e) => setPlayed(e.target.checked)} />
                  {played ? 'Marked as watched' : 'I have watched this video'}
                </label>
              )}
            </div>
          )
        })()}
      </div>

      {err && <p className="text-sm text-danger-fg" role="alert">{err}</p>}

      {lesson.type === 'acknowledgement' ? (
        <div className="space-y-3">
          {lesson.ack_requires_signature && (
            <div className="space-y-1">
              <label htmlFor="ack-sig" className="text-sm font-medium text-foreground">Type your full name to sign</label>
              <Input id="ack-sig" autoComplete="name" className={TAP_ALWAYS} value={signature} onChange={(e) => setSignature(e.target.value)} disabled={readOnly} />
            </div>
          )}
          <Button className="min-h-[44px]" onClick={sign} disabled={readOnly || pending || ackDone || (lesson.ack_requires_signature && !signature.trim())}>
            {readOnly ? 'Read-only preview' : ackDone ? 'Acknowledged' : pending ? 'Signing…' : view.acknowledged ? 'Finish acknowledging' : 'I acknowledge'}
          </Button>
        </div>
      ) : (
        <div className="space-y-2">
          <Button className="min-h-[44px]" onClick={complete} disabled={readOnly || pending || view.completed || !gateSatisfied}
                  aria-describedby={gateReason ? 'gate-reason' : undefined}>
            {readOnly ? 'Read-only preview' : view.completed ? 'Completed' : pending ? 'Saving…' : gateSatisfied ? 'Mark complete' : 'Finish the lesson to continue'}
          </Button>
          {gateReason && <p id="gate-reason" className="text-sm text-muted-foreground">{gateReason}</p>}
        </div>
      )}
    </div>
  )
}
