'use client'
import { useState, useTransition, useRef, useEffect } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { createClient } from '@/lib/supabase/client'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import {
  createModule, updateModule, addLesson, deleteLesson, importExam, setModuleStatus,
  createAudioUploadUrl, setLessonAudio, setLessonVideoUrl, getLessonAudioSignedUrl, getExamQuestions, forceRetakeModule,
} from './actions'
import { ChevronDown, Check, Lightbulb, ChevronsUpDown, RotateCcw } from 'lucide-react'
import { validateAudioFile, ALLOWED_AUDIO_EXTS } from '@/lib/training/audio-upload'
import { normalizeTitle } from '@/lib/training/normalize-title'
import { moduleCadenceNotes, describeCadence, type CadenceNote, type CadenceTargetLike } from '@/lib/training/cadence-summary'
import type { LessonType, ModuleStatus, ModuleWithDetail, TrainingExam, TrainingLesson, TrainingExamQuestion } from '@/types/training'
import { TAP_MD, TAP_SELECT_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const STATUS_PILL: Record<ModuleStatus, string> = {
  draft: 'bg-amber-100 text-amber-700',
  published: 'bg-emerald-100 text-emerald-700',
  archived: 'bg-slate-100 text-slate-600',
}
function StatusPill({ status }: { status: ModuleStatus }) {
  return (
    <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${STATUS_PILL[status] ?? STATUS_PILL.archived}`}>
      {status}
    </span>
  )
}

function RequiredPill({ required }: { required: boolean }) {
  return (
    <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
      required ? 'bg-indigo-100 text-indigo-700' : 'bg-slate-100 text-slate-600'}`}>
      {required ? 'Required' : 'Optional'}
    </span>
  )
}

/** Collapsible list of module editor cards with an Expand all / Collapse all
 *  toggle. Cards default to COLLAPSED so the page isn't overwhelming. */
interface CadenceSummaryView { detachments: CadenceTargetLike[]; clients: CadenceTargetLike[] }

export function ModuleList({ modules, assignmentView, canEdit }: {
  modules: ModuleWithDetail[]
  /** Training edit right (page: canEditSection(access, 'training')). View-only admins can expand and read
   *  every module but get no publish / edit / import controls (the actions refuse them anyway). */
  canEdit: boolean
  /** assignment targets + their cadence overrides, so each card can show what actually
   *  applies on top of the module's own refresher. null for the default curriculum. */
  assignmentView?: CadenceSummaryView | null
}) {
  const [openIds, setOpenIds] = useState<Set<string>>(new Set())
  const allOpen = modules.length > 0 && openIds.size === modules.length
  const toggle = (id: string) =>
    setOpenIds((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const toggleAll = () => setOpenIds(allOpen ? new Set() : new Set(modules.map((m) => m.id)))
  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <button type="button" onClick={toggleAll}
                className={cn(TAP_MD, 'inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-700')}>
          <ChevronsUpDown className="size-3.5" aria-hidden="true" />
          {allOpen ? 'Collapse all' : 'Expand all'}
        </button>
      </div>
      {modules.map((m) => (
        <ModuleCard key={m.id} module={m} open={openIds.has(m.id)} onToggle={() => toggle(m.id)} canEdit={canEdit}
          cadenceNotes={moduleCadenceNotes(assignmentView, m.id)} />
      ))}
    </div>
  )
}

const LESSON_TYPES: { value: LessonType; label: string }[] = [
  { value: 'audio', label: 'Audio (upload file)' },
  { value: 'video', label: 'Video (YouTube URL)' },
  { value: 'guide', label: 'Guide (markdown)' },
  { value: 'acknowledgement', label: 'Acknowledgement (read & sign)' },
]

/** A read-only load (nothing written) that REJECTED: neutral text, never the raw error. */
const LOAD_FAILED = 'Load failed — check your connection and try again.'
/** After a rejected create the list was not re-read (server unreachable): the next create click re-reads first and stops with one of these. */
const RECHECK_DONE = 'Check the list: the earlier save may have gone through. Click again to add it.'
const RECHECK_LESSONS_DONE = 'Check the lessons: the earlier save may have gone through. Click again to add it.'
const RECHECK_FAILED = "Couldn't check whether the earlier save went through. Check your connection, then click again."
const MODULE_LIST_MISSING = 'The module list had not loaded, so this click did not add anything. Check the list once it shows, then click again.'
/** Stable default: an inline `[]` default would change identity every render and look like refreshed props. */
const NO_TITLES: readonly string[] = []
const AUDIO_ACCEPT = ALLOWED_AUDIO_EXTS.map((e) => `.${e}`).join(',') + ',audio/*'

/** What a module's first import saves. After that the saved exam is sent back: the import writes every setting. */
const NEW_EXAM = { pass_pct: 80, draw_count: 10, attempts_before_alert: 3, time_limit_seconds: null, show_answers_policy: 'after_pass' } as const

const ANSWERS_WORDS = { after_pass: 'answers shown after passing', always: 'answers always shown', never: 'answers never shown' }

/** The settings an import keeps, in one sentence (questions per exam has its own box). */
function examSettingsSentence(e: Pick<TrainingExam, 'pass_pct' | 'attempts_before_alert' | 'time_limit_seconds' | 'show_answers_policy'>) {
  const secs = e.time_limit_seconds
  const limit = secs === null ? 'no time limit' : secs % 60 === 0 ? `${secs / 60}-minute limit` : `${secs}-second limit`
  const tries = `${e.attempts_before_alert} ${e.attempts_before_alert === 1 ? 'try' : 'tries'}`
  return `Pass mark ${e.pass_pct}%, ${limit}, alert after ${tries} without passing, ${ANSWERS_WORDS[e.show_answers_policy]}.`
}

/**
 * Upload an audio file DIRECTLY to Storage via a one-time signed URL (bypasses
 * the Vercel server-action body cap), then save its path onto the lesson.
 */
async function uploadAudioToLesson(
  moduleId: string, lessonId: string, file: File,
): Promise<{ ok: boolean; error?: string }> {
  const v = validateAudioFile({ name: file.name, size: file.size, type: file.type })
  if (!v.ok) return v
  const signed = await createAudioUploadUrl({ moduleId, lessonId, fileName: file.name })
  if (!signed.ok) return signed
  const { path, token } = signed.data!
  const supabase = createClient()
  const { error } = await supabase.storage.from('training-content')
    .uploadToSignedUrl(path, token, file, { contentType: file.type || undefined, upsert: true } as any)
  if (error) {
    addBreadcrumbLazy('action.rejected', 'training:audio-upload')
    return { ok: false, error: 'Upload failed — check your connection and try again.' }
  }
  return await setLessonAudio({ lessonId, audioPath: path })
}

export function NewModuleButton({ curriculumId, existingTitles = NO_TITLES }: {
  curriculumId: string
  /** null = the module list did not load: nothing is added until it does. The component stays mounted, keeping the draft and the duplicate check. */
  existingTitles?: readonly string[] | null
}) {
  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [isRequired, setIsRequired] = useState(true)
  const [nbUrl, setNbUrl] = useState('')
  const [err, setErr] = useState<string | null>(null)
  // True from a rejected create until the title is edited or a create succeeds: the rejected call may
  // have made the module, so the refreshed list is checked before a retry can duplicate it.
  const [lastRejected, setLastRejected] = useState(false)
  // True from a rejected create until the list was actually re-read: a refresh ran (`refreshedRef`, set by onRefreshed from any path) AND
  // its props arrived (`existingTitles` changed identity, the effect below). onRefreshed fires when the refresh is dispatched, not when
  // the new list is in, and the Retry / `online` re-runs happen outside the transition, so neither alone proves the list is fresh. While
  // it is set the next click re-reads first instead of inserting again (createModule is an unconditional insert).
  const unreadRef = useRef(false)
  const refreshedRef = useRef(false)
  const [pending, start] = useTransition()
  const safeRefresh = useSafeRefresh()

  const markRefreshed = () => { refreshedRef.current = true }
  useEffect(() => {
    // A lost list (null) is not a re-read: the guard stays set until titles arrive.
    if (existingTitles && refreshedRef.current) { refreshedRef.current = false; unreadRef.current = false }
  }, [existingTitles])

  function submit() {
    setErr(null)
    if (lastRejected && existingTitles?.some((t) => normalizeTitle(t) === normalizeTitle(title))) {
      setErr(`A module named "${title.trim()}" already exists — open it instead.`)
      return
    }
    if (!existingTitles || unreadRef.current) {
      // Locked by the transition until the re-read is decided; never inserts on this click.
      start(async () => {
        const r = await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, onRefreshed: markRefreshed })
        setErr(!existingTitles ? MODULE_LIST_MISSING : r === 'refreshed' ? RECHECK_DONE : RECHECK_FAILED)
      })
      return
    }
    // createModule no longer revalidatePath()s — the refresh below is the ONLY repaint. A
    // rejected call (network drop, deploy) may still have created the module: say so and
    // repaint once so the list shows the truth.
    start(async () => {
      let repaint = false
      try {
        const res = await createModule({
          curriculumId, title, isRequired,
          contentLanguage: 'en', notebooklmUrl: nbUrl.trim() || null,
        })
        // The server answered: ok is followed by the refresh below; a returned error revalidates nothing, so a
        // refresh owed by an earlier rejected create (it may have landed) runs here.
        const refreshOwed = noteServerReached()
        if (!res.ok) { setErr(res.error); repaint = refreshOwed; return }
        setOpen(false); setTitle(''); setIsRequired(true); setNbUrl(''); setLastRejected(false); unreadRef.current = false
        await safeRefresh({ startTransition: start })
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:create-module')
        setLastRejected(true)
        // Only a refresh dispatched AFTER this rejection can reconcile it. A signed-out rejection wrote nothing and owes none (the re-read would redirect to /login).
        if (!isSignedOutRejection(e)) { unreadRef.current = true; refreshedRef.current = false }
        setErr(actionFailureText(e, 'Add module failed — check your connection and try again. The module may already be created.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        // Awaited inside the transition (`pending` locks Create until the probe is decided). The dialog's fields are
        // local state, so a refresh does not wipe them. When the server is unreachable nothing is re-read (the list the
        // duplicate check reads stays stale) and unreadRef stays set, so the next click re-reads before it can insert.
        if (repaint) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, onRefreshed: markRefreshed, startTransition: start })
      }
    })
  }

  return (
    <>
      <Button onClick={() => setOpen(true)} disabled={!existingTitles} className={TAP_MD}>Add module</Button>
      <Dialog open={open} onOpenChange={(o) => { if (!o) { setOpen(false); setErr(null) } }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>New module</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="m-title">Title</Label>
              <Input id="m-title" value={title} onChange={(e) => { setTitle(e.target.value); setLastRejected(false) }} className={TAP_MD} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="m-nb">NotebookLM link <span className="text-muted-foreground">(optional)</span></Label>
              <Input id="m-nb" value={nbUrl} onChange={(e) => setNbUrl(e.target.value)}
                placeholder="https://notebooklm.google.com/notebook/…" className={TAP_MD} />
            </div>
            <div className="flex items-center gap-2 text-sm">
              <Checkbox id="m-required" className={TAP_SLOP_FIXED_MD} checked={isRequired}
                onCheckedChange={(c) => setIsRequired(c === true)} />
              <Label htmlFor="m-required" className={TAP_MD}>Required module</Label>
            </div>
            {/* The re-read asked for above can itself lose the list: then there is no list to check. */}
            {err && <p className="text-sm text-red-600">{err === RECHECK_DONE && !existingTitles ? MODULE_LIST_MISSING : err}</p>}
            <Button onClick={submit} disabled={pending || !title.trim()} className={TAP_MD}>
              {pending ? 'Creating…' : 'Create'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

/** One lesson row. Audio lessons get upload/replace + an inline preview player. */
function LessonRow({ lesson, moduleId, canEdit }: { lesson: TrainingLesson; moduleId: string; canEdit: boolean }) {
  const safeRefresh = useSafeRefresh()
  const [pending, start] = useTransition()
  const [err, setErr] = useState<string | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const replaceRef = useRef<HTMLInputElement>(null)
  const isAudio = lesson.type === 'audio'
  const isVideo = lesson.type === 'video'
  const [editingLink, setEditingLink] = useState(false)
  const [linkDraft, setLinkDraft] = useState('')
  const [confirmingRemove, setConfirmingRemove] = useState(false)

  function saveLink() {
    if (!linkDraft.trim()) { setErr('Paste the video link first.'); return }
    setErr(null)
    start(async () => {
      let repaint = false
      try {
        const r = await setLessonVideoUrl({ lessonId: lesson.id, videoUrl: linkDraft })
        const refreshOwed = noteServerReached() // setLessonVideoUrl revalidates nothing: ok is followed by the refresh, a returned error owes it here
        if (!r.ok) { setErr(r.error ?? 'Failed'); repaint = refreshOwed; return }
        setEditingLink(false)
        await safeRefresh({ startTransition: start })
      } catch (caught) {
        addBreadcrumbLazy('action.rejected', 'training:set-lesson-video-url')
        setErr(actionFailureText(caught, 'Save failed — check your connection and try again. The link may already be changed.'))
        if (!isSignedOutRejection(caught)) repaint = true
      } finally {
        if (repaint) await safeRefresh({ startTransition: start })
      }
    })
  }

  function remove() {
    setErr(null)
    start(async () => {
      let repaint = false
      try {
        const r = await deleteLesson(lesson.id)
        const refreshOwed = noteServerReached() // deleteLesson revalidates nothing: ok is followed by the refresh, a returned error owes it here
        if (!r.ok) { setErr(r.error ?? 'Failed'); repaint = refreshOwed; return }
        await safeRefresh({ startTransition: start })
      } catch (caught) {
        addBreadcrumbLazy('action.rejected', 'training:delete-lesson')
        setErr(actionFailureText(caught, 'Delete failed — check your connection and try again. The lesson may already be deleted.'))
        if (!isSignedOutRejection(caught)) repaint = true
      } finally {
        // Awaited inside the transition: `pending` disables the row's buttons until the probe is decided.
        if (repaint) await safeRefresh({ startTransition: start })
        // The box stays up, locked, until here: closed inside the transition, it goes when the new rows land.
        start(() => setConfirmingRemove(false))
      }
    })
  }

  function loadPreview() {
    setErr(null)
    start(async () => {
      // Read-only: a rejection shows the neutral message and never refreshes (nothing written).
      try {
        const r = await getLessonAudioSignedUrl(lesson.id)
        // A read revalidates nothing: a refresh owed by an earlier rejected write on this page runs now.
        if (noteServerReached()) await safeRefresh()
        if (!r.ok) { setErr(r.error); return }
        setPreviewUrl(r.data!.url)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:lesson-audio-preview')
        setErr(actionFailureText(e, LOAD_FAILED))
      }
    })
  }

  function onPickReplace(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const v = validateAudioFile({ name: file.name, size: file.size, type: file.type })
    if (!v.ok) { setErr(v.error); return }
    setErr(null)
    start(async () => {
      let repaint = false
      try {
        const up = await uploadAudioToLesson(moduleId, lesson.id, file)
        // A result (not a rejection) means the server answered (createAudioUploadUrl returned before the upload).
        const refreshOwed = noteServerReached()
        if (!up.ok) { setErr(up.error ?? 'Upload failed'); repaint = refreshOwed; return }
        setPreviewUrl(null)
        await safeRefresh({ startTransition: start })
      } catch (err) {
        addBreadcrumbLazy('action.rejected', 'training:replace-lesson-audio')
        setErr(actionFailureText(err, 'Upload failed — check your connection and try again. The audio may already be replaced.'))
        if (!isSignedOutRejection(err)) repaint = true
      } finally {
        if (repaint) await safeRefresh({ startTransition: start })
      }
    })
  }

  return (
    <li className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0">
          <span className="text-muted-foreground">{lesson.type}</span> · {lesson.title}
          {isAudio && !lesson.audio_path && <em className="text-amber-600"> · no audio yet</em>}
        </span>
        <div className="flex items-center gap-2 shrink-0">
          {pending && <span className="text-xs text-muted-foreground">working…</span>}
          {isAudio && lesson.audio_path && (
            <button disabled={pending} className={cn(TAP_MD, 'inline-flex items-center md:inline-block text-xs text-indigo-600 disabled:opacity-40')} onClick={loadPreview}>▶ Preview</button>
          )}
          {canEdit && isAudio && (
            <button disabled={pending} className={cn(TAP_MD, 'inline-flex items-center md:inline-block text-xs text-indigo-600 disabled:opacity-40')} onClick={() => replaceRef.current?.click()}>
              {lesson.audio_path ? 'Replace' : 'Upload'}
            </button>
          )}
          {canEdit && isVideo && !editingLink && (
            <button disabled={pending} className={cn(TAP_MD, 'inline-flex items-center md:inline-block text-xs text-indigo-600 disabled:opacity-40')}
              onClick={() => { setLinkDraft(lesson.video_url ?? ''); setErr(null); setEditingLink(true) }}>
              {lesson.video_url ? 'Edit link' : 'Add link'}
            </button>
          )}
          {canEdit && <button disabled={pending} className={cn(TAP_MD, 'inline-flex items-center md:inline-block text-red-600 text-xs disabled:opacity-40')} onClick={() => setConfirmingRemove(true)}>Remove</button>}
        </div>
      </div>
      {canEdit && (
        <ConfirmActionDialog
          open={confirmingRemove} onOpenChange={setConfirmingRemove}
          title="Remove this lesson?"
          description={<><span className="break-words font-medium">&quot;{lesson.title}&quot;</span> is removed from the module. Guards&apos; progress and signatures for it are deleted with it and cannot be restored.</>}
          confirmLabel="Remove lesson" confirmVariant="destructive" pending={pending} pendingLabel="Removing…"
          onConfirm={remove}
        />
      )}
      {isAudio && (
        // tap-ok: visually hidden (className="hidden") — triggered by the sibling
        // Replace/Upload button above, which carries the real 44px target. A hidden
        // input can't be tapped at all.
        <input ref={replaceRef} type="file" accept={AUDIO_ACCEPT} className="hidden"
          aria-label={`Replace audio for ${lesson.title}`} onChange={onPickReplace} />
      )}
      {previewUrl && <audio controls src={previewUrl} className="w-full" />}
      {canEdit && isVideo && editingLink && (
        <div className="flex flex-wrap items-center gap-2">
          <Input aria-label={`Video link for ${lesson.title}`} placeholder="YouTube URL" value={linkDraft} disabled={pending}
            onChange={(e) => setLinkDraft(e.target.value)} className={cn('w-72 max-w-full', TAP_MD)} />
          <Button size="sm" variant="outline" disabled={pending || !linkDraft.trim()} onClick={saveLink} className={TAP_MD}>Save link</Button>
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => { setEditingLink(false); setErr(null) }} className={TAP_MD}>Cancel</Button>
        </div>
      )}
      {err && <p className="text-xs text-red-600">{err}</p>}
    </li>
  )
}

/** Admin force-retake: reopens the module for every currently-certified guard. A confirm
 *  box prevents an accidental cohort-wide reset; the content-update toggle additionally
 *  bumps the module version so prior signatures are invalidated. Only shown for published
 *  modules that have a refresher interval set (recurring) — a one-shot module isn't
 *  meaningfully "re-certified". */
function ForceRetakeControl({ module }: { module: ModuleWithDetail }) {
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)
  const [contentUpdate, setContentUpdate] = useState(false)
  const [pending, start] = useTransition()
  const [msg, setMsg] = useState<string | null>(null)
  const [msgTone, setMsgTone] = useState<'ok' | 'warn'>('ok')
  const [err, setErr] = useState<string | null>(null)

  function run() {
    setErr(null); setMsg(null)
    // forceRetakeModule KEEPS its revalidatePath, so a response that arrives already carries
    // the repaint: success and a returned failure never refresh here. A REJECTED call lost
    // its response — and with it that revalidate — after possibly reopening some guards,
    // so only the rejection repaints.
    start(async () => {
      let repaint = false
      let keepOpen = false // nobody was reopened and some errored: the box stays, with the summary, to try again
      try {
        const res = await forceRetakeModule(module.id, { contentUpdate })
        // The server answered. Every ok revalidates (the action keeps its revalidatePath), so only a returned error can owe
        // a refresh here (an earlier rejected retake may have reopened guards).
        const refreshOwed = noteServerReached()
        if (!res.ok) { setErr(res.error); repaint = refreshOwed; return }
        const count = res.data?.count ?? 0
        const failures = res.data?.failures ?? 0
        const summary = `Reopened for ${count} guard${count === 1 ? '' : 's'}${failures ? ` · ${failures} failed` : ''}.`
        // Total failure (nobody reopened, some errored) → red, keep the box open to retry.
        if (count === 0 && failures > 0) { setErr(summary); keepOpen = true; return }
        setMsgTone(failures > 0 ? 'warn' : 'ok')   // partial failure → amber; clean → green
        setMsg(summary)
        setContentUpdate(false)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:force-retake')
        setErr(actionFailureText(e, 'Reopen failed — check your connection and try again. Some guards may already be reopened.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        // Awaited inside the transition (`pending` locks the confirm box until the probe is decided).
        if (repaint) await safeRefresh({ startTransition: start })
        if (!keepOpen) start(() => setOpen(false))
      }
    })
  }

  return (
    <div className="border-t pt-3">
      <button type="button" aria-haspopup="dialog" disabled={pending} onClick={() => { setOpen(true); setErr(null); setMsg(null) }}
        className={cn(TAP_MD, 'inline-flex items-center gap-1.5 text-xs font-medium text-orange-700 hover:text-orange-900 disabled:opacity-40')}>
        <RotateCcw className="size-3.5 shrink-0" aria-hidden="true" /> Reopen for all certified guards
      </button>
      <ConfirmActionDialog
        open={open} onOpenChange={(o) => { setOpen(o); if (!o) setContentUpdate(false) }}
        title="Reopen for all certified guards?"
        description={<>Every guard now certified on <span className="break-words font-medium">&quot;{module.title}&quot;</span> has to complete it again ({module.refresher_scope === 'exam_only' && module.exam ? 'the exam only' : 'the whole module'}).</>}
        confirmLabel="Reopen module" confirmVariant="destructive" pending={pending} pendingLabel="Reopening…"
        onConfirm={run}
      >
        <label className={cn(TAP_MD, 'flex items-start gap-2 text-sm')}>
          {/* tap-ok: the 44px box is the wrapping <label> (its text already wraps
              past 44px). No slop here — `items-start`/`mt-0.5` puts the glyph at
              the TOP, so a square centred on it would poke above the dialog. */}
          <Checkbox checked={contentUpdate} disabled={pending} onCheckedChange={(c) => setContentUpdate(c === true)} className="mt-0.5" />
          <span><span className="font-medium">Content changed</span> — also bump the version so prior signatures are invalidated and guards must re-sign acknowledgements.</span>
        </label>
        {err && <p className="text-sm text-danger-fg">{err}</p>}
      </ConfirmActionDialog>
      {msg && <p className={`pt-1 text-xs font-medium ${msgTone === 'warn' ? 'text-amber-700' : 'text-emerald-700'}`}>{msg}</p>}
      {err && !open && <p className="pt-1 text-xs text-red-600">{err}</p>}
    </div>
  )
}

export function ModuleCard({ module, open, onToggle, cadenceNotes = [], canEdit }: {
  module: ModuleWithDetail; open: boolean; onToggle: () => void; cadenceNotes?: CadenceNote[]
  /** Training edit right: false hides publish and the editing sections, and disables the settings fields. */
  canEdit: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [pending, start] = useTransition()
  const [err, setErr] = useState<string | null>(null)
  // The two card writes that ask first. act() closes the box when the write settles.
  const [confirming, setConfirming] = useState<'import' | 'unpublish' | null>(null)

  const [lType, setLType] = useState<LessonType>('audio')
  const [lTitle, setLTitle] = useState('')
  const [lValue, setLValue] = useState('')
  const [lFile, setLFile] = useState<File | null>(null)
  const addFileRef = useRef<HTMLInputElement>(null)
  // True from a rejected addLesson until the lessons were actually re-read: a refresh ran (`addRefreshedRef`, set by onRefreshed from any
  // path) AND its props arrived (`module.lessons` changed identity, the effect below); same reasoning as NewModuleButton's unreadRef.
  // While it is set the next Add lesson click re-reads first instead of inserting again (addLesson is an unconditional insert).
  const addUnreadRef = useRef(false)
  const addRefreshedRef = useRef(false)
  useEffect(() => {
    if (addRefreshedRef.current) { addRefreshedRef.current = false; addUnreadRef.current = false }
  }, [module.lessons])

  const [raw, setRaw] = useState('')
  const examSettings = module.exam ?? NEW_EXAM
  // Questions per exam: null = untouched, so the box follows the saved exam. A typed value is kept until an import succeeds.
  const [drawTyped, setDrawTyped] = useState<number | null>(null)
  // What that import saved, shown until the refreshed module arrives (its `exam` is then a new object).
  const [drawImported, setDrawImported] = useState<{ value: number; over: TrainingExam | null } | null>(null)
  const drawCount = drawTyped ?? (drawImported && drawImported.over === module.exam ? drawImported.value : examSettings.draw_count)

  // Lazy-loaded question-bank review (admins verify hints/answers before publish).
  const [reviewOpen, setReviewOpen] = useState(false)
  const [questions, setQuestions] = useState<TrainingExamQuestion[] | null>(null)
  const [reviewLoading, setReviewLoading] = useState(false)
  // Bumped when an import may have replaced the bank: a load started before that no longer answers for it.
  const bankRef = useRef(0)
  function dropBank() {
    bankRef.current += 1
    setQuestions(null); setReviewOpen(false); setReviewLoading(false)
  }

  const [nbUrl, setNbUrl] = useState(module.notebooklm_url ?? '')
  const [title, setTitle] = useState(module.title)
  const titleDirty = title.trim() !== module.title
  const nbDirty = nbUrl.trim() !== (module.notebooklm_url ?? '')

  const [rValue, setRValue] = useState(module.refresher_interval_value?.toString() ?? '')
  const [rUnit, setRUnit] = useState<'months' | 'days'>(module.refresher_interval_unit ?? 'months')
  const [rScope, setRScope] = useState<'full' | 'exam_only'>(module.refresher_scope ?? 'full')
  const intervalDirty =
    (rValue.trim() === '' ? null : Number(rValue)) !== (module.refresher_interval_value ?? null) ||
    (rValue.trim() === '' ? null : rUnit) !== (module.refresher_interval_unit ?? null) ||
    rScope !== (module.refresher_scope ?? 'full')

  /** Options for a recovery refresh: typed edits (title / link / interval / the add-lesson fields / pasted questions) stay on screen
   *  after a failed call, so an unreachable server says "your changes are still here". `addFormKept` is false once the add-lesson
   *  fields were reset (the closure still holds their pre-reset values). */
  const refreshOpts = (addFormKept = true) => ({
    ...(titleDirty || nbDirty || intervalDirty || raw.trim() !== '' || (addFormKept && (lTitle !== '' || lValue !== '' || lFile !== null))
      ? { message: UNSAVED_EDITS_TOAST_TEXT } : {}),
    onRefreshed: () => { addRefreshedRef.current = true }, // a refresh was dispatched: the guard clears when the new lessons arrive
  })

  function toggleReview() {
    setErr(null)
    const next = !reviewOpen
    setReviewOpen(next)
    if (next && questions === null && module.exam) {
      setReviewLoading(true)
      const bank = bankRef.current
      start(async () => {
        // Read-only: a rejection closes the panel (like a returned failure, so a retry
        // re-fetches), shows the neutral message and never refreshes (nothing written).
        try {
          const res = await getExamQuestions(module.exam!.id)
          // A read revalidates nothing: a refresh owed by an earlier rejected write on this page runs now.
          if (noteServerReached()) await safeRefresh(refreshOpts())
          if (bank !== bankRef.current) return
          if (!res.ok) { setErr(res.error); setReviewOpen(false); return }
          setQuestions(res.data ?? [])
        } catch (e) {
          addBreadcrumbLazy('action.rejected', 'training:exam-questions')
          if (bank !== bankRef.current) return
          setErr(actionFailureText(e, LOAD_FAILED))
          setReviewOpen(false)
        } finally {
          if (bank === bankRef.current) setReviewLoading(false)
        }
      })
    }
  }

  /** Every module write goes through here. The actions no longer revalidatePath(), so the
   *  refresh is the ONLY repaint: once on success; on a returned failure only when the action
   *  may have written before failing (`mayHaveWritten`); and once when the call REJECTS
   *  (network drop, deploy), where the write may have landed with only the response lost. */
  function act(
    fn: () => Promise<{ ok: boolean; error?: string }>,
    { verb, label, partial, mayHaveWritten = false }: { verb: string; label: string; partial: string; mayHaveWritten?: boolean },
  ) {
    setErr(null)
    start(async () => {
      let repaint = false
      try {
        const res = await fn()
        // The server answered. These actions revalidate nothing: an ok repaints below (after the result), a returned
        // failure only when it may have written; a refresh owed by an earlier rejected call runs either way.
        const refreshOwed = noteServerReached()
        if (!res.ok) { setErr(res.error ?? 'Failed'); repaint = mayHaveWritten || refreshOwed; return }
        await safeRefresh({ startTransition: start })
      } catch (e) {
        addBreadcrumbLazy('action.rejected', `training:${label}`)
        setErr(actionFailureText(e, `${verb} failed — check your connection and try again. ${partial}`))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        // Awaited inside the transition: `pending` disables every control until the probe is decided.
        if (repaint) await safeRefresh({ ...refreshOpts(), startTransition: start })
        // An open confirm box stays up, locked, until here: closed inside the transition, it goes when the new rows land.
        start(() => setConfirming(null))
      }
    })
  }

  const SAVE = { verb: 'Save', label: 'update-module', partial: 'The change may already be saved.' }
  const STATUS_PARTIAL = 'The status may already be changed.'

  function runImport() {
    act(async () => {
      let refused = false
      try {
        const res = await importExam({
          moduleId: module.id, passPct: examSettings.pass_pct, drawCount, attemptsBeforeAlert: examSettings.attempts_before_alert,
          timeLimitSeconds: examSettings.time_limit_seconds, showAnswersPolicy: examSettings.show_answers_policy, rawQuestions: raw,
        })
        refused = !res.ok
        if (res.ok) { setRaw(''); setDrawImported({ value: drawCount, over: module.exam }); setDrawTyped(null) }
        return res
      } finally {
        // Imported, or the answer was lost: the bank may be replaced, so the one on screen is no longer current.
        if (!refused) dropBank()
      }
    }, { verb: 'Import', label: 'import-exam', partial: 'The question bank may already be replaced.', mayHaveWritten: true })
  }

  /** Clear the add-lesson fields, including the native file input (setLFile alone leaves the
   *  chosen file showing in it). */
  function resetAddLessonForm() {
    setLTitle(''); setLValue(''); setLFile(null)
    if (addFileRef.current) addFileRef.current.value = ''
  }

  function addLessonHandler() {
    setErr(null)
    if (lType === 'audio') {
      if (!lFile) { setErr('Choose an audio file first.'); return }
      const v = validateAudioFile({ name: lFile.name, size: lFile.size, type: lFile.type })
      if (!v.ok) { setErr(v.error); return }
    }
    if (addUnreadRef.current) {
      // Locked by the transition until the re-read is decided; never inserts on this click.
      start(async () => {
        const r = await safeRefresh(refreshOpts())
        setErr(r === 'refreshed' ? RECHECK_LESSONS_DONE : RECHECK_FAILED)
      })
      return
    }
    // addLesson no longer revalidatePath()s. A returned failure from addLesson wrote nothing
    // (no repaint); anything after the create succeeded — the upload chain returning not-ok
    // or rejecting — leaves a lesson behind, so it repaints. A rejected addLesson itself may
    // have created the lesson with only the response lost.
    // Once the lesson exists (`created`) the add form is reset on EVERY exit, so a second
    // click cannot create a duplicate (the refreshed list shows it, with Replace beside it).
    // When addLesson itself failed or rejected the fields are kept: it is unknown whether the
    // lesson exists, and the admin may need to retry or edit them.
    start(async () => {
      let repaint = false
      let created = false
      try {
        const res = await addLesson({
          moduleId: module.id, type: lType, title: lTitle,
          videoUrl: lType === 'video' ? lValue : null,
          audioPath: null,
          guideMarkdown: lType === 'guide' ? lValue : null,
          ackText: lType === 'acknowledgement' ? lValue : null,
          ackRequiresSignature: lType === 'acknowledgement',
        })
        // addLesson revalidates nothing: a returned failure wrote nothing, so only an owed refresh runs; an ok is followed by
        // the refresh (or, when the upload chain fails, by the repaint in `finally`) on every path below.
        const refreshOwed = noteServerReached()
        if (!res.ok) { setErr(res.error ?? 'Failed'); repaint = refreshOwed; return }
        created = true
        if (lType === 'audio' && lFile && res.data?.id) {
          const up = await uploadAudioToLesson(module.id, res.data.id, lFile)
          noteServerReached() // the server answered; every outcome below refreshes (repaint, or the refresh after success)
          if (!up.ok) {
            setErr(`Lesson created, but the audio upload failed — use Replace to retry. (${up.error})`)
            resetAddLessonForm()
            repaint = true
            return
          }
        }
        resetAddLessonForm()
        addUnreadRef.current = false
        await safeRefresh({ startTransition: start })
      } catch (e) {
        if (created) {
          addBreadcrumbLazy('action.rejected', 'training:upload-lesson-audio')
          setErr(actionFailureText(e, 'Upload failed — check your connection and try again. The lesson was created and the audio may already be attached — use Replace if it is missing.'))
          resetAddLessonForm()
        } else {
          addBreadcrumbLazy('action.rejected', 'training:add-lesson')
          // Only a refresh dispatched AFTER this rejection can reconcile it. A signed-out rejection wrote nothing and owes none (the re-read would redirect to /login).
          if (!isSignedOutRejection(e)) { addUnreadRef.current = true; addRefreshedRef.current = false }
          setErr(actionFailureText(e, 'Add lesson failed — check your connection and try again. The lesson may already be created.'))
        }
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        if (repaint) await safeRefresh({ ...refreshOpts(!created), startTransition: start })
      }
    })
  }


  return (
    <div className="rounded-xl border">
      <div className="flex items-start justify-between gap-2 p-4">
        <button type="button" onClick={onToggle} aria-expanded={open}
                className={cn(TAP_MD, 'flex min-w-0 flex-1 items-start gap-2 text-left')}>
          <ChevronDown className={`mt-0.5 size-4 shrink-0 text-slate-400 transition-transform duration-200 motion-reduce:transition-none ${open ? '' : '-rotate-90'}`} aria-hidden="true" />
          <span className="min-w-0">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-semibold text-slate-900 break-words">{module.title}</span>
              <RequiredPill required={module.is_required} />
              <StatusPill status={module.status} />
            </span>
            <span className="mt-1 block text-xs text-muted-foreground">
              {module.lessons.length} lessons · {module.questionCount} questions
            </span>
          </span>
        </button>
        {canEdit && (module.status === 'draft'
          ? <Button size="sm" className={cn('shrink-0', TAP_MD)} onClick={() => act(() => setModuleStatus(module.id, 'published'), { verb: 'Publish', label: 'set-module-status', partial: STATUS_PARTIAL })} disabled={pending}>Publish</Button>
          : <Button size="sm" variant="outline" className={cn('shrink-0', TAP_MD)} onClick={() => setConfirming('unpublish')} disabled={pending}>Unpublish</Button>)}
      </div>
      {open && (
      <div className="space-y-3 border-t px-4 pb-4 pt-3">

      {/* A disabled fieldset disables every native control inside it, so a view-only admin reads the
          module's settings without any field that would only error on save. */}
      <fieldset disabled={!canEdit} className="contents">
      <div className="space-y-2 rounded-lg bg-slate-50 p-3">
        <div className="flex items-center gap-2">
          <Label htmlFor={`title-${module.id}`} className="w-24 shrink-0 text-xs text-muted-foreground">Title</Label>
          <Input id={`title-${module.id}`} value={title} onChange={(e) => setTitle(e.target.value)}
            className={cn('h-8 text-sm', TAP_MD)} />
          <Button size="sm" variant="ghost" className={cn('shrink-0', TAP_MD)} disabled={pending || !titleDirty || !title.trim()}
            onClick={() => act(() => updateModule(module.id, { title: title.trim() }), SAVE)}>Save</Button>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-24 shrink-0 text-xs text-muted-foreground">Requirement</span>
          <Checkbox id={`req-${module.id}`} className={TAP_SLOP_FIXED_MD} checked={module.is_required} disabled={pending}
            onCheckedChange={(c) => act(() => updateModule(module.id, { isRequired: c === true }), SAVE)} />
          <Label htmlFor={`req-${module.id}`} className={cn(TAP_MD, 'text-sm font-normal')}>Required module</Label>
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor={`nb-${module.id}`} className="w-24 shrink-0 text-xs text-muted-foreground">NotebookLM</Label>
          <Input id={`nb-${module.id}`} value={nbUrl} onChange={(e) => setNbUrl(e.target.value)}
            placeholder="https://notebooklm.google.com/notebook/…" className={cn('h-8 text-xs', TAP_MD)} />
          <Button size="sm" variant="ghost" className={cn('shrink-0', TAP_MD)} disabled={pending || !nbDirty}
            onClick={() => act(() => updateModule(module.id, { notebooklmUrl: nbUrl.trim() || null }), SAVE)}>Save</Button>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-slate-200 pt-2">
          <span className="w-24 shrink-0 text-xs text-muted-foreground">Refresher</span>
          <Input
            type="number" min={1} inputMode="numeric"
            aria-label="Refresher interval value"
            placeholder="—" value={rValue}
            onChange={(e) => setRValue(e.target.value.replace(/[^\d]/g, ''))}
            className={cn('h-8 w-16 text-sm', TAP_MD)} />
          <select aria-label="Refresher interval unit" value={rUnit}
            onChange={(e) => setRUnit(e.target.value as 'months' | 'days')}
            className={cn('rounded border px-2 text-base md:text-sm', TAP_SELECT_MD, 'md:h-8')}>
            <option value="months">months</option>
            <option value="days">days</option>
          </select>
          <span className="text-xs text-muted-foreground">·</span>
          <select aria-label="Retake scope" value={rScope}
            onChange={(e) => setRScope(e.target.value as 'full' | 'exam_only')}
            className={cn('rounded border px-2 text-base md:text-sm', TAP_SELECT_MD, 'md:h-8')}>
            <option value="full">whole module</option>
            <option value="exam_only">exam only</option>
          </select>
          <Button size="sm" variant="ghost" className={cn('shrink-0', TAP_MD)} disabled={pending || !intervalDirty}
            onClick={() => act(() => updateModule(module.id, {
              refresherValue: rValue.trim() === '' ? null : Number(rValue),
              refresherUnit: rValue.trim() === '' ? null : rUnit,
              refresherScope: rScope,
            }), SAVE)}>Save</Button>
        </div>
        <p className="pl-24 text-[11px] text-muted-foreground">
          Leave the number blank for no recurring requirement. &quot;Exam only&quot; re-opens just the exam on
          retake (whole-module otherwise); it falls back to whole-module when there is no exam.
        </p>
        {cadenceNotes.length > 0 && (
          <div className="ml-24 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-900">
            <p className="font-medium">This default is overridden by an assignment cadence:</p>
            <ul className="mt-1 space-y-0.5">
              {cadenceNotes.map((n) => (
                <li key={`${n.kind}-${n.targetId}`}>
                  {n.kind === 'client' ? 'Client' : 'Detachment'}{' '}
                  <span className="font-medium">{n.targetName}</span> — {describeCadence(n)}{' '}
                  <span className="text-amber-700">({n.scope === 'module' ? 'this module' : 'whole track'})</span>
                </li>
              ))}
            </ul>
            <p className="mt-1 text-amber-700">Guards at those targets use the cadence above, not the module default. Edit it in Assignment at the top of this page.</p>
          </div>
        )}
      </div>
      </fieldset>

      <ul className="text-sm space-y-1">
        {module.lessons.map((l) => <LessonRow key={l.id} lesson={l} moduleId={module.id} canEdit={canEdit} />)}
      </ul>

      {!canEdit && module.exam && module.questionCount > 0 && (
        <p className="border-t pt-3 text-xs text-muted-foreground">
          {module.questionCount} questions in the bank. Reviewing them shows the answer keys, so it needs Training edit access.
        </p>
      )}

      {canEdit && (<>
      <div className="flex flex-wrap items-end gap-2 border-t pt-3">
        <div className="space-y-1">
          <Label htmlFor={`lesson-type-${module.id}`} className="sr-only">Lesson type</Label>
          <select id={`lesson-type-${module.id}`} aria-label="Lesson type" className={cn('rounded border px-2 text-base md:text-sm', TAP_SELECT_MD)}
                  value={lType} onChange={(e) => { setLType(e.target.value as LessonType); setLValue(''); setLFile(null) }}>
            {LESSON_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </select>
        </div>
        <Input placeholder="Lesson title" value={lTitle} onChange={(e) => setLTitle(e.target.value)} className={cn('w-44', TAP_MD)} />
        {lType === 'audio'
          ? <input ref={addFileRef} type="file" accept={AUDIO_ACCEPT} aria-label="Audio file"
              className={cn('w-56 text-sm file:mr-2 file:rounded file:border file:bg-muted file:px-2 file:py-1 file:text-xs', TAP_MD)}
              onChange={(e) => setLFile(e.target.files?.[0] ?? null)} />
          : <Input placeholder={lType === 'video' ? 'YouTube URL' : 'content'}
              value={lValue} onChange={(e) => setLValue(e.target.value)} className={cn('w-56', TAP_MD)} />}
        <Button size="sm" variant="outline"
          disabled={pending || !lTitle.trim() || (lType === 'audio' && !lFile)}
          onClick={addLessonHandler} className={TAP_MD}>
          {pending && lType === 'audio' ? 'Uploading…' : 'Add lesson'}
        </Button>
      </div>

      <div className="border-t pt-3 space-y-2">
        <Label className="text-xs uppercase text-muted-foreground">Exam — paste questions</Label>
        {module.content_language === 'tl' && (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-900">
            <p className="font-medium">Tagalog/Taglish module — read the register before you paste.</p>
            <p className="mt-1">
              Questions here follow the guard Taglish register: talk to the guard in second person
              (<code>mo</code>, <code>ikaw</code>), no formal markers (<code>upang</code>,{' '}
              <code>bagama&apos;t</code>, <code>sapagkat</code>, <code>ipinagbabawal</code>), and the meaning of
              the stem, the options and the correct answer stays exactly the same. The full rules and the
              pre-edit checklist are in <code>docs/training/gadc-mcdonalds-taglish-register.md</code>.
            </p>
            <p className="mt-1">
              To reword a bank without changing its question IDs, use the targeted in-place update described in the
              register instead of re-importing.
            </p>
          </div>
        )}
        <Textarea rows={6} value={raw} onChange={(e) => setRaw(e.target.value)}
          placeholder={'Q: A guard’s primary duty is to…\nA) Detain\n*B) Observe & report\nC) Investigate\nHint: Think about what a guard records, not what they enforce.\nExplanation: Guards observe and report — they don’t detain or investigate.'} />
        <p className="text-xs text-muted-foreground">
          {examSettingsSentence(examSettings)} {module.exam ? 'Importing keeps these.' : 'The first import saves these.'}
        </p>
        <p className="text-[11px] text-muted-foreground">
          Mark the correct option with <code>*</code>. Optional <code>Hint:</code> shows during the exam (advisory); optional <code>Explanation:</code> shows in answer review after passing.
        </p>
        <div className="flex items-center gap-2">
          <Label htmlFor={`draw-count-${module.id}`} className="text-sm">Draw</Label>
          <Input id={`draw-count-${module.id}`} type="number" min={1} className={cn('w-20', TAP_MD)} value={drawCount}
                 onChange={(e) => setDrawTyped(Math.max(1, Number(e.target.value) || 1))} />
          <Button size="sm" variant="outline" className={TAP_MD} disabled={pending || !raw.trim()} onClick={() => (module.questionCount > 0 ? setConfirming('import') : runImport())}>Import exam</Button>
        </div>

        {module.exam && module.questionCount > 0 && (
          <div className="pt-1">
            <button type="button" onClick={toggleReview} aria-expanded={reviewOpen} aria-controls={`qbank-${module.id}`}
                    className={cn(TAP_MD, 'md:min-h-[36px]', 'inline-flex items-center gap-1.5 text-xs font-medium text-indigo-700 hover:text-indigo-900')}>
              <ChevronDown className={`size-3.5 transition-transform duration-200 motion-reduce:transition-none ${reviewOpen ? '' : '-rotate-90'}`} aria-hidden="true" />
              {reviewOpen ? 'Hide questions' : `Review questions (${module.questionCount})`}
            </button>
            <div id={`qbank-${module.id}`} aria-hidden={!reviewOpen}
                 className={`grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none ${reviewOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
              <div className="overflow-hidden">
                <div className="space-y-2 pt-2">
                  {reviewOpen && reviewLoading && <p className="text-xs text-muted-foreground">Loading…</p>}
                  {questions?.length === 0 && !reviewLoading && (
                    <p className="text-xs text-muted-foreground">No questions in this bank yet.</p>
                  )}
                  {questions && questions.length > 0 && (
                    <ol className="space-y-2">
                      {questions.map((q, i) => (
                        <li key={q.id} className="rounded-lg border bg-white p-3 text-sm space-y-2">
                          <p className="font-medium text-slate-900">{i + 1}. {q.stem}</p>
                          <ul className="space-y-1">
                            {q.options.map((opt) => {
                              const isCorrect = opt.key === q.correct_key
                              return (
                                <li key={opt.key}
                                    className={`flex items-start gap-2 rounded px-2 py-1 ${isCorrect ? 'bg-emerald-50 text-emerald-800' : 'text-slate-600'}`}>
                                  {isCorrect
                                    ? <Check className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                                    : <span className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />}
                                  <span><span className="font-medium">{opt.key}.</span> {opt.text}{isCorrect && <span className="ml-1.5 rounded bg-emerald-100 px-1 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-700">correct</span>}</span>
                                </li>
                              )
                            })}
                          </ul>
                          {q.hint && (
                            <p className="flex gap-1.5 rounded bg-indigo-50 px-2 py-1.5 text-indigo-900">
                              <Lightbulb className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                              <span><span className="font-medium">Hint: </span>{q.hint}</span>
                            </p>
                          )}
                          {q.explanation && (
                            <p className="whitespace-pre-line rounded bg-slate-50 px-2 py-1.5 text-slate-700"><span className="font-medium">Why: </span>{q.explanation}</p>
                          )}
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {module.status === 'published' && module.refresher_interval_value && (
        <ForceRetakeControl module={module} />
      )}
      </>)}

      </div>
      )}
      {err && <p className="px-4 pb-3 text-sm text-red-600">{err}</p>}
      {canEdit && (<>
        <ConfirmActionDialog
          open={confirming === 'import'} onOpenChange={(o) => { if (!o) setConfirming(null) }}
          title={`Replace ${module.questionCount} question${module.questionCount === 1 ? '' : 's'}?`}
          description="The pasted questions take the place of the ones in this module. The old ones are retired, not deleted: past attempts still show their answers. Hints and explanations you did not paste again are dropped."
          confirmLabel="Replace questions" confirmVariant="destructive" pending={pending} pendingLabel="Importing…"
          onConfirm={runImport}
        />
        <ConfirmActionDialog
          open={confirming === 'unpublish'} onOpenChange={(o) => { if (!o) setConfirming(null) }}
          title="Unpublish this module?"
          description={<>Guards stop seeing <span className="break-words font-medium">&quot;{module.title}&quot;</span> in their training until you publish it again, and it does not count towards finishing their training meanwhile. Nothing they have done is deleted.</>}
          confirmLabel="Unpublish" pending={pending} pendingLabel="Unpublishing…"
          onConfirm={() => act(() => setModuleStatus(module.id, 'draft'), { verb: 'Unpublish', label: 'set-module-status', partial: STATUS_PARTIAL })}
        />
      </>)}
    </div>
  )
}
