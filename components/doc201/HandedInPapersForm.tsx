'use client'

// "Receive originals": a guard hands HR several original 201 papers at once. Pick the guard, tick the papers, one received date,
// save once, next guard. Each paper is recorded on its own (the writer of the one-by-one button), so one refusal does not lose
// the others: what failed stays ticked with its reason, and the guard's rows are read again after every save.

import { useRef, useState } from 'react'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Panel } from '@/components/ui/panel'
import { PhtDate } from '@/components/datetime/PhtDate'
import { loadReceivePapers, recordHardCopies } from '@/lib/doc201/originals-actions'
import type { ReceiveLane, ReceivePaper } from '@/lib/doc201/receive-papers'
import type { CopyLane } from '@/lib/doc201/copy-badges'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, loadFailedText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const LOAD_REJECTED = loadFailedText("this guard's papers")
const SAVE_REJECTED = maybeDoneText('Saving', 'saved')

type Guard = { id: string; name: string; code: string | null }
type Saved = { key: string; label: string }
type Failure = { label: string; error: string }

/** The document a tick is for: the lane and its submission or generation. A tick holds only while the lane shown is still that one. */
const targetOf = (l: ReceiveLane) => `${l.lane}:${l.target.kind === 'pending' ? l.target.submissionId : l.target.expectedGeneration}`

export default function HandedInPapersForm({ today }: { today: string }) {
  const safeRefresh = useSafeRefresh()
  const [guard, setGuard] = useState<Guard | null>(null)
  /** Bumped by "Next guard": a fresh picker, focused. */
  const [pickerKey, setPickerKey] = useState(0)
  const [papers, setPapers] = useState<ReceivePaper[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  /** docKey -> targetOf(the lane ticked). */
  const [ticked, setTicked] = useState<ReadonlyMap<string, string>>(new Map())
  const [laneChoice, setLaneChoice] = useState<Record<string, CopyLane>>({})
  const [failures, setFailures] = useState<Record<string, Failure>>({})
  const [saved, setSaved] = useState<Saved[]>([])
  const [saveError, setSaveError] = useState<string | null>(null)
  // Kept from one guard to the next: a batch handed in on one day.
  const [receivedOn, setReceivedOn] = useState(today)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const guardId = useRef<string | null>(null)
  /** The latest load; an earlier one that answers late (another guard was picked) is dropped. */
  const latestLoad = useRef(0)

  async function load(employeeId: string) {
    const mine = ++latestLoad.current
    setLoadError(null)
    try {
      const res = await loadReceivePapers({ employeeId })
      const owed = noteServerReached()
      if (mine === latestLoad.current) {
        if ('error' in res) setLoadError(res.error)
        else setPapers(res.data.papers)
      }
      if (owed) await safeRefresh()
    } catch (err) {
      if (isNextRedirect(err) || mine !== latestLoad.current) return
      addBreadcrumbLazy('action.rejected', 'doc201-receive:load')
      setLoadError(actionFailureText(err, LOAD_REJECTED))
      if (!isSignedOutRejection(err)) await safeRefresh()
    }
  }

  function pick(next: Guard | null) {
    latestLoad.current++
    guardId.current = next?.id ?? null
    setGuard(next)
    setPapers(null)
    setLoadError(null)
    setTicked(new Map())
    setLaneChoice({})
    setFailures({})
    setSaved([])
    setSaveError(null)
    setNote('')
    if (next) void load(next.id)
  }

  const laneOf = (p: ReceivePaper): ReceiveLane | null => p.lanes.find((l) => l.lane === laneChoice[p.docKey]) ?? p.lanes[0] ?? null
  const isTicked = (docKey: string, lane: ReceiveLane | null) => !!lane && !lane.held && ticked.get(docKey) === targetOf(lane)
  const chosen = (papers ?? []).flatMap((paper) => {
    const lane = laneOf(paper)
    return lane && isTicked(paper.docKey, lane) ? [{ paper, lane }] : []
  })
  const invalidDate = !receivedOn || receivedOn > today

  async function save(e: React.FormEvent) {
    e.preventDefault()
    if (!guard || saving.current || chosen.length === 0 || invalidDate) return
    saving.current = true
    setBusy(true)
    setSaveError(null)
    const { id } = guard
    try {
      const res = await recordHardCopies({
        employeeId: id,
        receivedOn,
        note: note.trim() || null,
        items: chosen.map(({ paper, lane }) => ({
          docKey: paper.docKey,
          expectedReceiptId: lane.receiptId,
          ...(lane.target.kind === 'pending' ? { forSubmissionId: lane.target.submissionId } : { expectedGeneration: lane.target.expectedGeneration }),
        })),
      })
      const owed = noteServerReached()
      if ('error' in res) {
        setSaveError(res.error)
        if (owed) await safeRefresh()
        return
      }
      const sent = (docKey: string) => chosen.find((c) => c.paper.docKey === docKey)
      const nameOf = (docKey: string) => sent(docKey)?.paper.docLabel ?? docKey
      const done = res.data.results.filter((r) => r.error === null)
      const failed = res.data.results.filter((r) => r.error !== null)
      // Which document each receipt was for: both lanes of one paper can be saved in turn.
      const added: Saved[] = done.map((r) => {
        const lane = sent(r.docKey)?.lane
        return { key: `${r.docKey}:${lane ? targetOf(lane) : ''}`, label: lane ? `${nameOf(r.docKey)} · ${lane.label}` : nameOf(r.docKey) }
      })
      setSaved((before) => [...before.filter((s) => !added.some((a) => a.key === s.key)), ...added])
      setFailures(Object.fromEntries(failed.map((r) => [r.docKey, { label: nameOf(r.docKey), error: r.error! }])))
      setTicked((before) => new Map([...before].filter(([docKey]) => failed.some((r) => r.docKey === docKey))))
      // Nothing saved means nothing was revalidated, so a refresh an earlier rejected save owed still has to run.
      if (owed && done.length === 0) void safeRefresh()
      // Saved, refused or unsure: the next save must compare against what is there now.
      await load(id)
    } catch (err) {
      if (isNextRedirect(err)) return
      addBreadcrumbLazy('action.rejected', 'doc201-receive:save')
      setSaveError(actionFailureText(err, SAVE_REJECTED))
      // Some may have been saved: read the rows again once the server answers, so a second Save cannot go on old ones.
      if (!isSignedOutRejection(err)) await safeRefresh({ onRefreshed: () => { if (guardId.current === id) void load(id) } })
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  const unlisted = Object.entries(failures).filter(([docKey]) => !papers?.some((p) => p.docKey === docKey))

  return (
    <div className="space-y-4 text-sm">
      <Panel title="Guard">
        {/* A fieldset so the guard cannot be changed while a save is running. */}
        <fieldset disabled={busy} className="min-w-0 space-y-2">
          <Label htmlFor="receive-guard">Name or guard code</Label>
          <EmployeePicker
            key={pickerKey}
            name="receive_originals_guard"
            inputId="receive-guard"
            autoFocus={pickerKey > 0}
            onChange={(e) => pick(e ? { id: e.id, name: e.full_name, code: e.guard_code } : null)}
          />
          {guard && (
            <Button type="button" variant="outline" className={TAP_MD} onClick={() => { pick(null); setPickerKey((k) => k + 1) }}>
              Next guard
            </Button>
          )}
        </fieldset>
      </Panel>

      {guard && (
        <Panel title={`Papers handed in by ${guard.name}${guard.code ? ` (${guard.code})` : ''}`}>
          <form onSubmit={save} className="space-y-4">
            {saved.length > 0 && (
              <Alert role="status">
                <AlertDescription>
                  <p className="font-medium">Saved as received:</p>
                  <ul className="list-disc pl-5">
                    {saved.map((s) => <li key={s.key} className="break-words">{s.label}</li>)}
                  </ul>
                </AlertDescription>
              </Alert>
            )}
            {saveError && (
              <Alert variant="destructive">
                <AlertDescription>{saveError}</AlertDescription>
              </Alert>
            )}
            {unlisted.map(([docKey, f]) => (
              <p key={docKey} role="alert" className="break-words text-destructive">{f.label}: {f.error}</p>
            ))}
            {loadError && (
              <Alert variant="destructive">
                <AlertDescription className="space-y-2">
                  <p>{loadError}</p>
                  <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => void load(guard.id)}>Try again</Button>
                </AlertDescription>
              </Alert>
            )}
            {!papers && !loadError && <p role="status">Loading the papers…</p>}
            {papers && papers.length === 0 && <p className="text-muted-foreground">There are no papers to receive for this guard.</p>}
            {papers && papers.length > 0 && (
              <>
                <ul className="divide-y">
                  {papers.map((paper) => {
                    const lane = laneOf(paper)
                    const tickable = !!lane && !lane.held
                    return (
                      <li key={paper.docKey} className="space-y-1 py-2">
                        <label className={cn(TAP_MD, 'flex items-center gap-3', tickable && 'cursor-pointer')}>
                          <input
                            type="checkbox"
                            className="h-5 w-5 shrink-0"
                            disabled={busy || !tickable}
                            checked={isTicked(paper.docKey, lane)}
                            onChange={(e) => {
                              const { checked } = e.target
                              setTicked((before) => {
                                const next = new Map(before)
                                if (checked && lane) next.set(paper.docKey, targetOf(lane))
                                else next.delete(paper.docKey)
                                return next
                              })
                              // Stay on this document after a reload, even if another one is then listed first.
                              if (checked && lane) setLaneChoice((before) => ({ ...before, [paper.docKey]: lane.lane }))
                            }}
                          />
                          <span className="min-w-0 break-words">
                            <span className="font-medium">{paper.docLabel}</span>
                            <span className="block text-muted-foreground">
                              {lane ? lane.state : 'Nothing to receive'}
                              {lane?.expiry && <> · expires <PhtDate ymd={lane.expiry} /></>}
                            </span>
                          </span>
                        </label>
                        {paper.lanes.length > 1 && (
                          <fieldset className="pl-8">
                            <legend className="sr-only">{paper.docLabel}: for which document?</legend>
                            {paper.lanes.map((l) => (
                              <label key={l.lane} className={cn(TAP_MD, 'flex cursor-pointer items-center gap-2')}>
                                <input
                                  type="radio"
                                  name={`lane-${paper.docKey}`}
                                  className="h-4 w-4 shrink-0"
                                  disabled={busy}
                                  checked={lane?.lane === l.lane}
                                  onChange={() => {
                                    // The user's own switch: a ticked paper stays ticked, now for this document.
                                    if (isTicked(paper.docKey, lane)) setTicked((before) => new Map(before).set(paper.docKey, targetOf(l)))
                                    setLaneChoice((before) => ({ ...before, [paper.docKey]: l.lane }))
                                  }}
                                />
                                <span>{l.label}</span>
                              </label>
                            ))}
                          </fieldset>
                        )}
                        {paper.lanes.length === 1 && <p className="pl-8 text-muted-foreground">{paper.lanes[0].label}</p>}
                        {failures[paper.docKey] && <p role="alert" className="pl-8 text-destructive">{failures[paper.docKey].error}</p>}
                      </li>
                    )
                  })}
                </ul>
                <div className="space-y-1.5">
                  <Label htmlFor="receive-date">Date received</Label>
                  <Input id="receive-date" type="date" required max={today} value={receivedOn} disabled={busy}
                    onChange={(e) => setReceivedOn(e.target.value)} className={TAP_MD} />
                  {receivedOn > today && <p role="alert" className="text-destructive">The received date cannot be in the future.</p>}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="receive-note">Note (optional)</Label>
                  <Input id="receive-note" maxLength={200} value={note} disabled={busy} onChange={(e) => setNote(e.target.value)} className={TAP_MD} />
                </div>
                <Button type="submit" className={cn(TAP_MD, 'w-full md:w-auto')} disabled={busy || invalidDate || chosen.length === 0}>
                  {busy ? 'Saving…' : chosen.length === 0 ? 'Mark received' : `Mark ${chosen.length} paper${chosen.length === 1 ? '' : 's'} received`}
                </Button>
              </>
            )}
          </form>
        </Panel>
      )}
    </div>
  )
}
