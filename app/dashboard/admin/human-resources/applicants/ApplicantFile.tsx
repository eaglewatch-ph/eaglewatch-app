'use client'

// app/dashboard/admin/human-resources/applicants/ApplicantFile.tsx
//
// One applicant's file: details, status, today's place in the line, interview notes, history. A panel from the bottom on a
// phone and from the side on a laptop. It is read again after every write; the old file stays on screen meanwhile, so
// notes being typed are never thrown away.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { StatusChip } from '@/components/ui/status-chip'
import { Textarea } from '@/components/ui/textarea'
import { formatLineNumber } from '@/lib/applicants/copy'
import {
  POSITION_KEYS,
  RECOMMENDATION_KEYS,
  STAGE_LABELS,
  STAGE_MOVES,
  type PositionKey,
  type Recommendation,
  type StageKey,
} from '@/lib/applicants/types'
import { actionFailureText, loadFailedText } from '@/lib/ui/failure-text'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { useIsMobile } from '@/lib/use-is-mobile'
import { cn } from '@/lib/utils'
import {
  loadApplicantFile,
  moveApplicantInLine,
  saveApplicantInterview,
  setApplicantStage,
  updateApplicantDetails,
  type ApplicantDetails,
  type ApplicantFile as FileData,
  type FileInterview,
  type FileVisit,
  type LineMoveTo,
} from './actions'
import type { RunWrite } from './ApplicantsDesk'
import { lackingText, lineLabel, POSITION_LABELS, RECOMMENDATION_LABELS, STAGE_CHIP_TONE } from './applicants-config'
import StageDialog, { moveLabel } from './StageDialog'

const OPEN_FOR_LINE: readonly StageKey[] = ['new', 'requirement_completion', 'returned', 'passed']
const SELECT_CLASS = cn('rounded-md border bg-background px-3 text-base md:text-sm', TAP_SELECT_MD)
const EMPLOYEES = '/dashboard/admin/human-resources/employees'
const MATCH_WHY = { name_and_cell: 'same name and cell number', cell: 'same cell number', name: 'same name' } as const

export default function ApplicantFile({
  applicantId, today, canEdit, run, busy, onClose, onOpenOther, returnFocus,
}: {
  applicantId: string
  today: string
  canEdit: boolean
  run: RunWrite
  busy: boolean
  onClose: () => void
  onOpenOther: (id: string) => void
  returnFocus: (event: Event) => void
}) {
  const phone = useIsMobile()
  const [file, setFile] = useState<FileData | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [move, setMove] = useState<StageKey | null>(null)
  const [moveError, setMoveError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  /** The visit whose interview notes are typed and not saved: the form stays on it while a newer visit arrives. */
  const [draftVisit, setDraftVisit] = useState<string | null>(null)
  const unsaved = draftVisit !== null
  /** What to do once HR agrees to drop unsaved notes. */
  const [leaving, setLeaving] = useState<(() => void) | null>(null)
  const asked = useRef(0)

  const load = useCallback(async () => {
    const mine = ++asked.current
    try {
      const res = await loadApplicantFile(applicantId)
      if (mine !== asked.current) return
      if ('error' in res) return setLoadError(res.error)
      setFile(res.data)
      setLoadError(null)
    } catch (e) {
      if (mine === asked.current) setLoadError(actionFailureText(e, loadFailedText('this file')))
    }
  }, [applicantId])

  useEffect(() => {
    void load()
  }, [load])

  const leave = (then: () => void) => (unsaved ? setLeaving(() => then) : then())
  const paint = (patch: Partial<ApplicantDetails>) => setFile((f) => (f ? { ...f, details: { ...f.details, ...patch } } : f))

  const details = file?.details
  const latest = file?.visits[0]
  const todayVisit = latest?.date === today ? latest : undefined
  const notesVisit = file?.visits.find((v) => v.id === draftVisit) ?? latest

  async function moveLine(visit: FileVisit, to: LineMoveTo, second = false) {
    if (!details) return
    const answer = await run({ verb: 'Change', done: 'changed' }, () => moveApplicantInLine(visit.id, details.rev, to, second))
    if (!answer) return
    setNotice(answer.ok ? null : answer.text)
    if (answer.ok) {
      setFile((f) =>
        f && {
          ...f,
          details: { ...f.details, rev: answer.data.rev },
          visits: f.visits.map((v) => (v.id === visit.id ? { ...v, line: to, secondInterview: to === 'waiting' ? second : v.secondInterview } : v)),
        },
      )
    }
    await load()
  }

  async function saveStage(to: StageKey, input: Parameters<Parameters<typeof StageDialog>[0]['onSave']>[0]) {
    if (!details) return
    const answer = await run({ verb: 'Save', done: 'saved' }, () => setApplicantStage({ applicantId, rev: details.rev, to, ...input }))
    if (!answer) return
    if (answer.ok) {
      paint({ stage: to, rev: answer.data.rev })
      setNotice(null)
      setMove(null)
    } else if (answer.refusal?.result === 'changed') {
      // someone else changed the person: show the new state before anything is chosen again
      setNotice(answer.text)
      setMove(null)
    } else {
      setMoveError(answer.text)
    }
    await load()
  }

  const moves = details
    ? STAGE_MOVES[details.stage].filter((to) => to !== 'endorsed' || details.position === 'security_guard' || details.position === 'supervisor')
    : []

  return (
    <Sheet open onOpenChange={(open) => !open && !busy && leave(onClose)}>
      <SheetContent
        side={phone ? 'bottom' : 'right'}
        className={cn('gap-0 overflow-y-auto', phone ? 'max-h-[92dvh] rounded-t-2xl' : 'w-full sm:max-w-xl')}
        onCloseAutoFocus={returnFocus}
      >
        <SheetHeader className="pr-14">
          <SheetTitle className="break-words">{details ? `${details.firstName} ${details.lastName}` : 'Applicant'}</SheetTitle>
          <SheetDescription>
            {details
              ? `${todayVisit ? `Number ${formatLineNumber(todayVisit.number)} · ` : ''}${POSITION_LABELS[details.position]}`
              : 'Applicant file'}
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-5 px-4 pb-6 text-sm">
          {loadError && <LoadFailedAlert what="this file" error={loadError} onRetry={() => void load()} />}
          {notice && (
            <p role="alert" className="rounded-lg bg-warning-bg px-3 py-2 text-warning-fg">
              {notice}
            </p>
          )}
          {!file && !loadError && <p className="text-muted-foreground">Loading…</p>}
          {file && details && (
            <>
              {file.samePerson.length > 0 && (
                <Warning title="May already have applied">
                  {file.samePerson.map((p) => (
                    <li key={p.id} className="flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0 break-words">
                        {p.name} · {STAGE_LABELS[p.stage]}
                      </span>
                      <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => leave(() => onOpenOther(p.id))}>
                        Open that record
                      </Button>
                    </li>
                  ))}
                </Warning>
              )}
              {file.employeeMatches.length > 0 && (
                <Warning title="May have worked here before">
                  {file.employeeMatches.map((m) => (
                    <li key={m.employeeId} className="break-words">
                      <Link href={`${EMPLOYEES}/${m.employeeId}`} target="_blank" className={cn('inline-flex items-center text-link underline', TAP_MD)}>
                        {m.fullName}
                      </Link>{' '}
                      ({MATCH_WHY[m.why]}){m.rehire?.flagged && '. Was out on permanent AWOL before.'}
                    </li>
                  ))}
                </Warning>
              )}

              <section className="space-y-2">
                <h3 className="font-semibold">Details</h3>
                {editing ? (
                  <DetailsForm
                    details={details}
                    run={run}
                    busy={busy}
                    onDone={(next) => {
                      setEditing(false)
                      if (next !== undefined) setNotice(next)
                    }}
                    onAnswered={(patch) => {
                      if (patch) paint(patch)
                      void load()
                    }}
                    onOpenOther={(id) => leave(() => onOpenOther(id))}
                  />
                ) : (
                  <>
                    <p className="break-words">
                      Cell: {details.cell ?? 'none'} · {POSITION_LABELS[details.position]}
                      {details.source === 'hr' ? ' · added by HR' : ' · signed up by phone'}
                    </p>
                    {canEdit && (
                      <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => setEditing(true)}>
                        Edit
                      </Button>
                    )}
                  </>
                )}
              </section>

              <section className="space-y-2">
                <h3 className="font-semibold">Status</h3>
                <StatusChip tone={STAGE_CHIP_TONE[details.stage]}>{STAGE_LABELS[details.stage]}</StatusChip>
                {details.stageReason && <p className="break-words">Reason: {details.stageReason}</p>}
                {details.lacking.length > 0 && <p>Missing: {lackingText(details.lacking)}</p>}
                {details.proposedPost && <p className="break-words">Site: {details.proposedPost}</p>}
                {details.stage === 'endorsed' && canEdit && (
                  <p>
                    <Link href={`${EMPLOYEES}/new`} target="_blank" className={cn('inline-flex items-center text-link underline', TAP_MD)}>
                      Now make the employee record
                    </Link>
                  </p>
                )}
                {canEdit && (
                  <div className="flex flex-wrap gap-2">
                    {moves.map((to) => (
                      <Button
                        key={to}
                        type="button"
                        variant="outline"
                        size="sm"
                        className={TAP_MD}
                        disabled={busy}
                        onClick={() => {
                          setMoveError(null)
                          setMove(to)
                        }}
                      >
                        {moveLabel(details.stage, to)}
                      </Button>
                    ))}
                  </div>
                )}
              </section>

              {todayVisit && (
                <section className="space-y-2">
                  <h3 className="font-semibold">Today&apos;s line</h3>
                  <p>{lineLabel(todayVisit.line, todayVisit.table)}</p>
                  {canEdit && (
                    <LineButtons visit={todayVisit} stage={details.stage} busy={busy} onMove={(to, second) => void moveLine(todayVisit, to, second)} />
                  )}
                </section>
              )}

              <section className="space-y-3">
                <h3 className="font-semibold">Interview notes</h3>
                {canEdit && notesVisit && (
                  <InterviewForm
                    key={notesVisit.id}
                    visit={notesVisit}
                    saved={file.interviews.find((i) => i.visitId === notesVisit.id && i.mine)}
                    run={run}
                    busy={busy}
                    onDraft={setDraftVisit}
                    onAnswered={() => void load()}
                  />
                )}
                {file.interviews
                  .filter((i) => !(canEdit && i.mine && i.visitId === notesVisit?.id))
                  .map((i) => (
                    <InterviewSet key={i.id} set={i} />
                  ))}
                {!canEdit && file.interviews.length === 0 && <p className="text-muted-foreground">No notes yet.</p>}
              </section>

              <section className="space-y-2">
                <h3 className="font-semibold">Visits</h3>
                <ul className="space-y-1">
                  {file.visits.map((v) => (
                    <li key={v.id}>
                      <PhtDate ymd={v.date} /> · number {formatLineNumber(v.number)} · {lineLabel(v.line, v.table)}
                      {v.cameBack && ' · came back'}
                      {v.secondInterview && ' · second interview'}
                      {v.calledByName && ` · called by ${v.calledByName}`}
                      {v.stageAtClose && ` · ${STAGE_LABELS[v.stageAtClose]} at 11:55 PM`}
                    </li>
                  ))}
                </ul>
              </section>

              <section className="space-y-2">
                <h3 className="font-semibold">History</h3>
                <ul className="space-y-2">
                  {file.history.map((e) => (
                    <li key={e.id} className="break-words">
                      <span className="block">
                        {e.kind === 'stage' && e.toStage
                          ? `${e.fromStage ? STAGE_LABELS[e.fromStage] : 'New Today'} to ${STAGE_LABELS[e.toStage]}`
                          : { created: 'File opened for this person', signed_up: 'Signed up', details: 'Details changed', stage: 'Status changed' }[e.kind]}
                        {e.reason && `: ${e.reason}`}
                        {e.lacking.length > 0 && ` (missing: ${lackingText(e.lacking)})`}
                        {e.proposedPost && ` (site: ${e.proposedPost})`}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        <PhtDateTime value={e.at} preset="medium" />
                        {e.actorName && ` · ${e.actorName}`}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            </>
          )}
        </div>
        {move && details && (
          <StageDialog
            from={details.stage}
            to={move}
            currentLacking={details.lacking}
            busy={busy}
            error={moveError}
            onClose={() => setMove(null)}
            onSave={(input) => void saveStage(move, input)}
          />
        )}
        <ConfirmActionDialog
          open={leaving !== null}
          onOpenChange={(open) => !open && setLeaving(null)}
          title="Leave without saving your notes?"
          description="The interview notes you typed are not saved yet."
          confirmLabel="Leave without saving"
          confirmVariant="destructive"
          onConfirm={() => {
            setLeaving(null)
            setDraftVisit(null)
            leaving?.()
          }}
        />
      </SheetContent>
    </Sheet>
  )
}

function Warning({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-lg bg-warning-bg px-3 py-2 text-warning-fg">
      <p className="font-semibold">{title}</p>
      <ul className="mt-1 space-y-1">{children}</ul>
    </div>
  )
}

function LineButtons({
  visit, stage, busy, onMove,
}: {
  visit: FileVisit
  stage: StageKey
  busy: boolean
  onMove: (to: LineMoveTo, second?: boolean) => void
}) {
  const atTable = visit.line === 'called' || visit.line === 'with_interviewer'
  const finished = visit.line === 'done' && OPEN_FOR_LINE.includes(stage)
  const button = (label: string, to: LineMoveTo, second = false) => (
    <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={busy} onClick={() => onMove(to, second)}>
      {label}
    </Button>
  )
  return (
    <div className="flex flex-wrap gap-2">
      {visit.line === 'called' && button('Start interview', 'with_interviewer')}
      {atTable && button('Finish', 'done')}
      {visit.line === 'called' && button('Not here', 'not_here')}
      {(atTable || visit.line === 'not_here' || finished) && button('Back in line', 'waiting')}
      {(visit.line === 'with_interviewer' || finished) && button('Second interview', 'waiting', true)}
    </div>
  )
}

function DetailsForm({
  details, run, busy, onDone, onAnswered, onOpenOther,
}: {
  details: ApplicantDetails
  run: RunWrite
  busy: boolean
  /** Closes the form. A string or null replaces the panel's notice; nothing leaves it. */
  onDone: (notice?: string | null) => void
  onAnswered: (patch: Partial<ApplicantDetails> | null) => void
  onOpenOther: (id: string) => void
}) {
  // what the form was opened from: the file may be read again under it
  const [opened] = useState(() => ({
    rev: details.rev,
    values: { firstName: details.firstName, lastName: details.lastName, cell: details.cell ?? '', position: details.position },
  }))
  const [values, setValues] = useState(opened.values)
  const [error, setError] = useState<string | null>(null)
  const [otherId, setOtherId] = useState<string | null>(null)
  const field = (name: 'firstName' | 'lastName' | 'cell', label: string) => (
    <label className="flex flex-col gap-1 font-medium">
      {label}
      <Input value={values[name]} autoComplete="off" className={TAP_MD} onChange={(e) => setValues((v) => ({ ...v, [name]: e.target.value }))} />
    </label>
  )

  /** Whether the record now holds exactly these, so that saving on its newer rev overwrites nothing unseen. */
  const holds = (v: typeof values) =>
    details.firstName === v.firstName.trim() &&
    details.lastName === v.lastName.trim() &&
    (details.cell ?? '') === v.cell.trim() &&
    details.position === v.position

  async function save() {
    // `values`: a save whose answer was lost has landed, and its retry must not be refused
    const rev = holds(opened.values) || holds(values) ? details.rev : opened.rev
    const answer = await run({ verb: 'Save', done: 'saved' }, () => updateApplicantDetails({ applicantId: details.id, rev, ...values }))
    if (!answer) return
    if (answer.ok) {
      onAnswered({ ...values, cell: values.cell || null, rev: answer.data.rev })
      onDone(null)
      return
    }
    if (answer.refusal?.result === 'changed') {
      // someone else changed the person: show the new record before anything is saved again
      onDone(answer.text)
      onAnswered(null)
      return
    }
    setError(answer.text)
    setOtherId(answer.refusal?.result === 'already_exists' ? answer.refusal.applicantId : null)
    onAnswered(null)
  }

  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      {field('firstName', 'First name')}
      {field('lastName', 'Last name')}
      {field('cell', 'Cell number')}
      <label className="flex flex-col gap-1 font-medium">
        Position
        <select value={values.position} className={SELECT_CLASS} onChange={(e) => setValues((v) => ({ ...v, position: e.target.value as PositionKey }))}>
          {POSITION_KEYS.map((key) => (
            <option key={key} value={key}>
              {POSITION_LABELS[key]}
            </option>
          ))}
        </select>
      </label>
      {error && (
        <p role="alert" className="text-danger-fg">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {otherId && (
          <Button type="button" variant="outline" className={TAP_MD} onClick={() => onOpenOther(otherId)}>
            Open that record
          </Button>
        )}
        <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => onDone()}>
          Cancel
        </Button>
        <Button type="submit" className={TAP_MD} disabled={busy}>
          Save details
        </Button>
      </div>
    </form>
  )
}

type Draft = { training: string; subjects: string[]; impression: string; recommendation: Recommendation | ''; uniform: '' | 'yes' | 'no' }

const draftOf = (set?: FileInterview): Draft => ({
  training: set?.training ?? '',
  subjects: [0, 1, 2].map((i) => set?.topSubjects[i] ?? ''),
  impression: set?.impression ?? '',
  recommendation: set?.recommendation ?? '',
  uniform: set?.uniformComplete == null ? '' : set.uniformComplete ? 'yes' : 'no',
})

const SAVED = 'Notes saved.'

/** Whether a stored set is what sending this draft stores (the action trims, and drops empty subjects). */
const isStored = (set: FileInterview, sent: Draft): boolean => {
  const subjects = sent.subjects.map((s) => s.trim()).filter(Boolean)
  const asStored = { ...sent, training: sent.training.trim(), subjects: [0, 1, 2].map((i) => subjects[i] ?? ''), impression: sent.impression.trim() }
  return JSON.stringify(draftOf(set)) === JSON.stringify(asStored)
}

/** The caller's own notes on one visit. What is typed lives here and is never overwritten by a re-read of the file. */
function InterviewForm({
  visit, saved, run, busy, onDraft, onAnswered,
}: {
  visit: FileVisit
  saved?: FileInterview
  run: RunWrite
  busy: boolean
  /** This visit while its typed notes are not saved, else null. */
  onDraft: (visitId: string | null) => void
  onAnswered: () => void
}) {
  const [typed, setTyped] = useState<Draft | null>(null)
  const [stored, setStored] = useState<{ draft: Draft; rev: number } | null>(null)
  /** The rev the typed text started from; null = whatever is stored when saving. */
  const [base, setBase] = useState<number | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  /** Saves not confirmed, refused or answer lost: the first rev one was sent at, and each save that may have landed. */
  const [doubt, setDoubt] = useState<{ rev: number; sent: { rev: number; draft: Draft }[] } | null>(null)

  const unsaved = typed !== null && typed !== stored?.draft
  // until the re-read carries the set just saved, show what was saved
  const shown = unsaved ? typed : stored && (saved?.rev ?? 0) < stored.rev ? stored.draft : draftOf(saved)

  useEffect(() => {
    onDraft(unsaved ? visit.id : null)
  }, [unsaved, visit.id, onDraft])

  // Stored notes newer than an unconfirmed save are either that save, landed, or someone else's: theirs are replaced only
  // by HR's choice. A landed save is stored at exactly the rev it was sent at plus one.
  const newer = doubt && saved && saved.rev > doubt.rev ? saved : null
  const landed = newer !== null && !!doubt?.sent.some((s) => newer.rev === s.rev + 1 && isStored(newer, s.draft))
  const theirs = unsaved && !landed ? newer : null

  const change = (patch: Partial<Draft>) => {
    if (!unsaved) {
      setBase(Math.max(saved?.rev ?? 0, stored?.rev ?? 0))
      // the boxes already show the newer notes, so there is nothing left to settle
      if (newer) setDoubt(null)
    }
    setTyped({ ...shown, ...patch })
    setMessage(null)
  }

  /** `over`: the rev of the stored notes HR chose to replace. */
  async function save(over?: number) {
    const draft = shown
    const before = typed
    const rev = over ?? (unsaved ? (landed ? newer?.rev : base) : null) ?? Math.max(saved?.rev ?? 0, stored?.rev ?? 0)
    const answer = await run({ verb: 'Save', done: 'saved' }, () =>
      saveApplicantInterview({
        visitId: visit.id,
        rev,
        training: draft.training,
        topSubjects: draft.subjects,
        impression: draft.impression,
        recommendation: draft.recommendation || null,
        uniformComplete: draft.uniform === '' ? null : draft.uniform === 'yes',
      }),
    )
    if (!answer) return
    if (answer.ok) {
      // text typed while this was on its way stays, unsaved, on top of what was just stored
      setTyped((now) => (now === before ? draft : now))
      setStored({ draft, rev: answer.data.rev })
      setBase(answer.data.rev)
      setDoubt(null)
      setMessage(SAVED)
    } else {
      const refused = answer.refusal?.result === 'changed'
      if (refused || answer.uncertain) {
        // keep the rev that was sent: only a re-read holding what was sent moves it on
        setBase(rev)
        setDoubt((d) => ({ rev: d?.rev ?? rev, sent: [...(d?.sent ?? []), ...(refused ? [] : [{ rev, draft }])] }))
      }
      // after an unconfirmed save, "changed" may only mean that it landed: do not blame someone else
      setMessage(refused && doubt ? 'Not saved yet.' : answer.text)
    }
    onAnswered()
  }

  return (
    <form
      className="space-y-2 rounded-lg border p-3"
      onSubmit={(e) => {
        e.preventDefault()
        // Enter in a box must not replace the other notes
        if (!theirs) void save()
      }}
    >
      <p className="font-medium">
        Your notes, visit of <PhtDate ymd={visit.date} />
      </p>
      <label className="flex flex-col gap-1">
        Training
        <Textarea value={shown.training} maxLength={2000} className="text-base md:text-sm" onChange={(e) => change({ training: e.target.value })} />
      </label>
      <fieldset className="space-y-2">
        <legend className="mb-1">Top three subjects</legend>
        {shown.subjects.map((subject, i) => (
          <Input
            key={i}
            value={subject}
            aria-label={`Subject ${i + 1}`}
            className={TAP_MD}
            onChange={(e) => change({ subjects: shown.subjects.map((s, j) => (j === i ? e.target.value : s)) })}
          />
        ))}
      </fieldset>
      <label className="flex flex-col gap-1">
        Impression
        <Textarea value={shown.impression} maxLength={2000} className="text-base md:text-sm" onChange={(e) => change({ impression: e.target.value })} />
      </label>
      <label className="flex flex-col gap-1">
        Recommendation
        <select value={shown.recommendation} className={SELECT_CLASS} onChange={(e) => change({ recommendation: e.target.value as Draft['recommendation'] })}>
          <option value="">None yet</option>
          {RECOMMENDATION_KEYS.map((key) => (
            <option key={key} value={key}>
              {RECOMMENDATION_LABELS[key]}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1">
        Uniform complete
        <select value={shown.uniform} className={SELECT_CLASS} onChange={(e) => change({ uniform: e.target.value as Draft['uniform'] })}>
          <option value="">Not checked</option>
          <option value="yes">Yes</option>
          <option value="no">No</option>
        </select>
      </label>
      {message && <p role="status">{message === SAVED && unsaved ? 'Notes saved. What you typed after that is not saved yet.' : message}</p>}
      {theirs ? (
        <div key="replace" className="space-y-2">
          <p>These are the saved notes. Yours are still in the boxes above and are not saved.</p>
          <InterviewSet set={theirs} />
          <Button type="button" variant="outline" className={cn('h-auto whitespace-normal', TAP_MD)} disabled={busy} onClick={() => void save(theirs.rev)}>
            Replace saved notes with mine
          </Button>
        </div>
      ) : (
        <Button key="save" type="submit" variant="outline" className={TAP_MD} disabled={busy}>
          Save notes
        </Button>
      )}
    </form>
  )
}

function InterviewSet({ set }: { set: FileInterview }) {
  return (
    <div className="space-y-1 rounded-lg bg-muted p-3 break-words">
      <p className="font-medium">
        {set.mine ? 'You' : (set.interviewerName ?? 'Former staff')}, visit of <PhtDate ymd={set.visitDate} />
      </p>
      {set.training && <p>Training: {set.training}</p>}
      {set.topSubjects.length > 0 && <p>Top subjects: {set.topSubjects.join(', ')}</p>}
      {set.impression && <p>Impression: {set.impression}</p>}
      {set.recommendation && <p>Recommendation: {RECOMMENDATION_LABELS[set.recommendation]}</p>}
      {set.uniformComplete !== null && <p>Uniform complete: {set.uniformComplete ? 'yes' : 'no'}</p>}
    </div>
  )
}
