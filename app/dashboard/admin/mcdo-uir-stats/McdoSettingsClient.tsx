'use client'

// Admin "McDo UIR Stats" Settings tab (plan Task 13): switches, pace and caps, pauses with the block reason, the form-definition
// cards, the type mapping, the test send and the workbook import (plan Task 14). The lists that need a person live on Overview,
// progress on Progress, the held list on Held and the alert history on Alerts.
// Every control calls an admin action (actions.ts); switches and anything that re-opens sending use ConfirmActionDialog (h34).
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import {
  approveFormDefinition, continueBacklog, refreshFormDefinition, resumeAfterAiPause, resumeSending, saveFormTarget,
  setBacklogPaused, updateMcdoPace, updateMcdoSwitches,
} from './actions'
import MappingEditor from './MappingEditor'
import McdoImportCard from './McdoImportCard'
import TestSendPanel from './TestSendPanel'
import { useRunner } from './useRunner'
import { PACE_LIMITS, paceProblem, type PaceInput } from './validate'
import type { FormRefreshData, McdoSettingsData, TargetView } from './types'

const AI_CAP_REMINDER =
  'The monthly AI cap is shared with everyday grammar checks. Raise it before the backlog runs (see the AI budget card on the Overview tab), or sending pauses at the cap.'

function Card({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="rounded-lg border border-gray-200 bg-white p-4">
      <h2 id={id} className="text-base font-semibold text-gray-900">{title}</h2>
      {children}
    </section>
  )
}

// ---- switches and pause controls -------------------------------------------------------------------------------------------

type Pending = { lane: 'new' | 'backlog'; want: boolean } | { resume: 'ai' | 'send' | 'continue' } | null

function SwitchesCard({ data }: { data: McdoSettingsData }) {
  const { settings: s, progress: p, mcdo, canEdit } = data
  const { busy, run } = useRunner('That change', 'saved', 'mcdo-uir-stats:switches')
  const [pending, setPending] = useState<Pending>(null)
  const [reminder, setReminder] = useState(false)

  const onBlock = (lane: 'new' | 'backlog'): string | null => {
    if (!p.production) return 'Can only be switched on from the live app.'
    if (!mcdo.fullHash || !mcdo.approved) return mcdo.changed ? "McDo's form changed: approve the new version first." : "Approve McDo's form definition first."
    if (lane === 'backlog' && !s.importConfirmedAt) return 'Confirm the workbook import first (Import card).'
    return null
  }

  async function confirm() {
    if (!pending) return
    let res: unknown = null
    if ('lane' in pending) {
      const input = pending.lane === 'new' ? { newEnabled: pending.want } : { backlogEnabled: pending.want }
      const r = await run('switch', () => updateMcdoSwitches(input), (d) => (d.movedToBacklog > 0 ? `Switched. ${d.movedToBacklog} earlier new reports moved to the backlog.` : 'Switched.'))
      if (r?.data.aiCapReminder) setReminder(true)
      res = r
    } else if (pending.resume === 'ai') res = await run('resume-ai', () => resumeAfterAiPause(), 'AI tidy-up resumed.')
    else if (pending.resume === 'send') res = await run('resume-send', () => resumeSending(), 'Sending resumed.')
    else res = await run('continue', () => continueBacklog(), 'Backlog continues.')
    if (res) setPending(null)
  }

  const lanes = [
    { lane: 'new' as const, label: 'New reports', on: s.newEnabled, text: 'Each approved McDo report goes to the form soon after approval, ahead of the backlog.' },
    { lane: 'backlog' as const, label: 'Backlog', on: s.backlogEnabled, text: 'Older approved reports, oldest incident day first, at the pace set below.' },
  ]
  const title = !pending ? '' : 'lane' in pending
    ? `Switch ${pending.lane === 'new' ? 'new reports' : 'the backlog'} ${pending.want ? 'on' : 'off'}?`
    : pending.resume === 'ai' ? 'Resume the AI tidy-up?' : pending.resume === 'send' ? 'Resume sending?' : 'Continue the backlog?'
  const description = !pending ? '' : 'lane' in pending
    ? pending.want
      ? `Approved McDo reports will start going into McDo's real form${pending.lane === 'backlog' ? `, at most ${s.pace.rampDay1} on day 1, then ${s.pace.rampDays2to4}, then ${s.pace.rampAfter} a day. ${AI_CAP_REMINDER}` : `, at most ${s.pace.newCapRun} per run and ${s.pace.newCapDay} per day. New reports approved before now stay in the backlog.`}`
      : 'Nothing more is sent from this lane. Reports already sent stay sent; the rest wait.'
    : pending.resume === 'ai' ? 'Sending uses the AI tidy-up again. If it is still failing it pauses again.'
    : pending.resume === 'send' ? 'The sender starts again on its next run. Check the McDo form and the alert history first.'
    : "Today's batch of the backlog is released and the following days continue at the set pace."

  return (
    <Card id="mcdo-switches-h" title="Switches">
      <div className="mt-3 space-y-3">
        {lanes.map(({ lane, label, on, text }) => {
          const blocked = on ? null : onBlock(lane)
          return (
            <div key={lane} className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-gray-200 px-3 py-2">
              <div>
                <p className="text-sm font-medium text-gray-900">{label}: <span className={on ? 'text-green-700' : 'text-gray-600'}>{on ? 'ON' : 'off'}</span></p>
                <p className="text-xs text-gray-500">{text}</p>
                {blocked && canEdit ? <p className="text-xs text-amber-800">{blocked}</p> : null}
              </div>
              <Button type="button" size="sm" variant={on ? 'outline' : 'default'} disabled={!canEdit || busy !== null || blocked !== null} onClick={() => setPending({ lane, want: !on })}>
                {on ? 'Switch off…' : 'Switch on…'}
              </Button>
            </div>
          )
        })}
      </div>
      {(s.backlogEnabled || reminder) ? <p role="note" className="mt-3 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">{AI_CAP_REMINDER}</p> : null}

      <h3 className="mt-4 text-sm font-semibold text-gray-900">Pauses</h3>
      {data.blocks.length === 0 ? <p className="mt-1 text-sm text-green-700">Nothing is blocking either lane right now.</p> : (
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm text-gray-700">
          {data.blocks.map((b) => <li key={b.text}>{b.lane === 'all' ? '' : b.lane === 'new' ? 'New reports: ' : 'Backlog: '}{b.text}</li>)}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {s.backlogEnabled ? (
          <Button type="button" size="sm" variant="outline" disabled={!canEdit || busy !== null}
            onClick={() => void run('pause', () => setBacklogPaused(!s.backlogPaused), s.backlogPaused ? 'Backlog resumed.' : 'Backlog paused.')}>
            {s.backlogPaused ? 'Resume backlog' : 'Pause backlog'}
          </Button>
        ) : null}
        {s.backlogEnabled && p.pace.dayNumber >= 2 && s.continueAt === null ? (
          <Button type="button" size="sm" disabled={!canEdit || busy !== null} onClick={() => setPending({ resume: 'continue' })}>Continue (day {p.pace.dayNumber})</Button>
        ) : null}
        {s.aiPausedAt ? <Button type="button" size="sm" disabled={!canEdit || busy !== null} onClick={() => setPending({ resume: 'ai' })}>Resume AI tidy-up</Button> : null}
        {s.sendPausedAt || s.backoffUntil ? <Button type="button" size="sm" disabled={!canEdit || busy !== null} onClick={() => setPending({ resume: 'send' })}>Resume sending</Button> : null}
      </div>
      <ConfirmActionDialog open={pending !== null} onOpenChange={(o) => { if (!o) setPending(null) }} title={title} description={description}
        confirmLabel={pending && 'lane' in pending ? (pending.want ? 'Switch on' : 'Switch off') : 'Resume'} pendingLabel="Saving…" pending={busy !== null} onConfirm={() => void confirm()} />
    </Card>
  )
}

// ---- pace -------------------------------------------------------------------------------------------------------------------

function PaceCard({ data }: { data: McdoSettingsData }) {
  const { settings: s, progress: p, canEdit } = data
  const { busy, run } = useRunner('Save', 'saved', 'mcdo-uir-stats:pace')
  const [draft, setDraft] = useState<PaceInput>(s.pace)
  const problem = paceProblem(draft)
  const dirty = JSON.stringify(draft) !== JSON.stringify(s.pace)
  const num = (key: keyof PaceInput, label: string, max: number) => (
    <label className="text-xs text-gray-600">{label}
      <input type="number" min={0} max={max} className="mt-1 block w-28 rounded-md border border-gray-300 px-2 py-1 text-sm" disabled={!canEdit || busy !== null}
        value={Number.isNaN(draft[key] as number) ? '' : (draft[key] as number)} onChange={(e) => setDraft({ ...draft, [key]: e.target.value === '' ? NaN : Number(e.target.value) })} />
    </label>
  )
  const time = (key: 'windowStart' | 'windowEnd', label: string) => (
    <label className="text-xs text-gray-600">{label}
      <input type="time" className="mt-1 block rounded-md border border-gray-300 px-2 py-1 text-sm" disabled={!canEdit || busy !== null} value={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} />
    </label>
  )
  return (
    <Card id="mcdo-pace-h" title="Pace and safety limits">
      <p className="mt-1 text-sm text-gray-600">
        Today: <strong>{p.pace.sentToday}</strong> of {p.pace.dailyLimit} backlog reports sent (day {p.pace.dayNumber}); {p.newLane.sentTodayAll} new reports sent.
        Times are Philippine time.{p.pace.estimate.finishDatePht ? <> At this pace the backlog finishes about <PhtDate ymd={p.pace.estimate.finishDatePht} />.</> : null}
        {p.pace.lastSentAt ? <> Last send <PhtDateTime value={p.pace.lastSentAt} preset="medium" />.</> : null}
      </p>
      <form className="mt-3 flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); if (!problem) void run('pace', () => updateMcdoPace(draft), 'Pace saved.') }}>
        {num('rampDay1', 'Backlog day 1', PACE_LIMITS.rampMax)}
        {num('rampDays2to4', 'Days 2 to 4', PACE_LIMITS.rampMax)}
        {num('rampAfter', 'Day 5 on', PACE_LIMITS.rampMax)}
        {time('windowStart', 'Window starts')}
        {time('windowEnd', 'Window ends')}
        {num('newCapRun', 'New cap per run', PACE_LIMITS.capRunMax)}
        {num('newCapDay', 'New cap per day', PACE_LIMITS.capDayMax)}
        <Button type="submit" size="sm" disabled={!canEdit || !dirty || problem !== null || busy !== null}>{busy ? 'Saving…' : 'Save pace'}</Button>
      </form>
      {problem && dirty ? <p role="alert" className="mt-1 text-sm text-red-700">{problem}</p> : null}
    </Card>
  )
}

// ---- form definition ---------------------------------------------------------------------------------------------------------

function FormTargetCard({ view, canEdit, production }: { view: TargetView; canEdit: boolean; production: boolean }) {
  const isTest = view.target === 'test'
  const { busy, run } = useRunner('That change', 'saved', `mcdo-uir-stats:form-${view.target}`)
  const [refreshed, setRefreshed] = useState<FormRefreshData | null>(null)
  const [url, setUrl] = useState('')
  const [open, setOpen] = useState(false)
  const hash = refreshed?.hash ?? view.fullHash
  const approved = refreshed ? refreshed.approved : view.approved
  return (
    <div className="rounded-md border border-gray-200 p-3" data-testid={`mcdo-form-${view.target}`}>
      <h3 className="text-sm font-semibold text-gray-900">{isTest ? 'Test form (EagleWatch-owned)' : "McDo's form"}</h3>
      <p className="mt-1 text-sm text-gray-700">
        {view.hash ? <>Version <code>{view.hash}</code> · {view.questionCount} questions · {view.resolves ? 'all needed questions found' : 'questions missing'} · </> : 'Not read yet · '}
        {approved ? <span className="text-green-700">approved</span> : <span className="text-amber-800">{view.changed || refreshed?.changed ? 'changed since approval' : 'not approved'}</span>}
        {view.checkedAt ? <> · checked <PhtDateTime value={view.checkedAt} preset="medium" /></> : null}
      </p>
      {!isTest ? <p className="text-xs text-gray-500">{production ? "The address comes from the live app's settings and is never stored or shown." : 'The McDo form can only be read from the live app.'}</p> : null}
      {isTest ? (
        <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={async (e) => { e.preventDefault(); if (await run('save', () => saveFormTarget({ target: 'test', formUrl: url }), 'Test form address saved.')) { setUrl(''); setRefreshed(null) } }}>
          <label className="min-w-[18rem] flex-1 text-xs text-gray-600">{view.hasAddress ? 'Replace the test form address' : 'Test form address (Microsoft Forms link)'}
            <input className="mt-1 block w-full rounded-md border border-gray-300 px-2 py-1 text-sm" value={url} onChange={(e) => setUrl(e.target.value)} disabled={!canEdit || busy !== null} />
          </label>
          <Button type="submit" size="sm" variant="outline" disabled={!canEdit || url.trim() === '' || busy !== null}>Save address</Button>
        </form>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={!canEdit || busy !== null || (isTest ? !view.hasAddress : !production)}
          onClick={async () => { const r = await run('refresh', () => refreshFormDefinition(view.target), 'Form read.'); if (r) setRefreshed(r.data) }}>
          {busy === 'refresh' ? 'Reading…' : 'Read the form now'}
        </Button>
        <Button type="button" size="sm" disabled={!canEdit || busy !== null || !hash || approved || (refreshed?.missingQuestions ?? (view.resolves === false ? 1 : 0)) > 0} onClick={() => setOpen(true)}>Approve this version…</Button>
      </div>
      {refreshed && refreshed.changes.length > 0 ? (
        <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-gray-700" aria-label="Changes since the previous reading">
          {refreshed.changes.map((c) => <li key={c.text}>{c.text}</li>)}
        </ul>
      ) : null}
      <ConfirmActionDialog open={open} onOpenChange={setOpen} pending={busy !== null} title="Approve this form version?" confirmLabel="Approve" pendingLabel="Approving…"
        description={isTest ? 'Test sends will only run against this exact version.' : 'The sender will only send while the form still matches this exact version. Reports held because the form changed are re-checked.'}
        onConfirm={async () => { if (hash && (await run('approve', () => approveFormDefinition(view.target, hash), (d) => `Approved. ${d.rechecked} held reports re-checked.`))) setOpen(false) }} />
    </div>
  )
}

// ---- page --------------------------------------------------------------------------------------------------------------------

export default function McdoSettingsClient({ data }: { data: McdoSettingsData }) {
  const { progress: p, settings: s } = data
  return (
    <>
      {!data.canEdit ? <p role="note" className="rounded-md border border-gray-200 bg-gray-50 px-4 py-2 text-sm text-gray-700">You can look at this page, but your access is read-only.</p> : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <SwitchesCard data={data} />
        <PaceCard data={data} />
      </div>

      <Card id="mcdo-form-h" title="Form definition">
        <p className="mt-1 text-sm text-gray-600">
          Sending only runs against a form version an admin approved. Read the form, review what changed, then approve it.
        </p>
        <div className="mt-3 grid gap-3 lg:grid-cols-2">
          <FormTargetCard view={data.mcdo} canEdit={data.canEdit} production={p.production} />
          <FormTargetCard view={data.test} canEdit={data.canEdit} production={p.production} />
        </div>
      </Card>

      <MappingEditor mappings={data.mappings} typeChoices={data.typeChoices} mappingVersion={s.mappingVersion} canEdit={data.canEdit} />
      <TestSendPanel testReady={data.test.approved} canEdit={data.canEdit} />

      <McdoImportCard latestImport={data.latestImport} earlierLooseImports={data.earlierLooseImports} importConfirmedAt={s.importConfirmedAt} canEdit={data.canEdit} />
    </>
  )
}
