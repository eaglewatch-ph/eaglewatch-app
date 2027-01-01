'use client'

// One person's positions on all sites and for how long, as a table (cards on a phone), with "Correct" and "Add an earlier
// position" for whoever passes `edit`. The same position over the same dates is one line. The saves are the caller's.

import { useState } from 'react'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ListCard } from '@/components/ui/list-card'
import { StatusChip } from '@/components/ui/status-chip'
import { PhtDate } from '@/components/datetime/PhtDate'
import { guardPeriod, positionLines, sinceAge, type PeriodEdit, type PositionHistoryRow, type PositionLine } from '@/lib/employees/supervisor-periods'
import type { CorrectionResult } from '@/lib/employees/supervisor-results'
import type { PersonHistory } from '@/lib/employees/position-history'
import { useRecordWrite, type WriteFailure } from '@/lib/ui/use-record-write'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_ALWAYS, TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { PositionOptions } from './position-options'

export interface EarlierPosition {
  siteId: string
  position: string
  startedOn: string | null
  endedOn: string
}

export interface PositionHistoryEdit {
  correct: (edits: PeriodEdit[]) => Promise<CorrectionResult>
  add: (period: EarlierPosition) => Promise<{ ok: true } | WriteFailure>
}

interface Props {
  history: PersonHistory
  today: string
  /** Absent for a viewer without the edit right: the list only. */
  edit?: PositionHistoryEdit
  /** After a save, for a caller that loads the history itself. */
  onChanged?: () => void
}

type Line = PositionLine<PositionHistoryRow>

/** Stable: the picker searches again whenever this object changes. */
const ANY_SITE = { activeOnly: false }

function sourceText(line: Line, names: Record<string, string>) {
  const row = line.rows[0]
  const by = row.created_by && names[row.created_by] ? ` by ${names[row.created_by]}` : ''
  if (row.source === 'app') return `Changed in the app${by}`
  if (row.source === 'manual') return `Added by hand${by}`
  if (row.source === 'paper') return 'Paper order'
  return 'On file when the history began'
}

const date = (ymd: string | null, unknown: string) => (ymd ? <PhtDate ymd={ymd} /> : unknown)

export default function PositionHistoryList({ history, today, edit, onChanged }: Props) {
  /** `rows` hold what is stored now; `from` / `to` what is typed. */
  const [editing, setEditing] = useState<{ title: string; current: boolean; rows: PositionHistoryRow[]; from: string; to: string } | null>(null)
  const [adding, setAdding] = useState(false)
  const [position, setPosition] = useState('')
  const [siteId, setSiteId] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const { write, pending, error, setError } = useRecordWrite()
  const safeRefresh = useSafeRefresh()

  function correct(e: React.FormEvent) {
    e.preventDefault()
    const { rows, from: newFrom, to: newTo } = editing!
    const startedOn = newFrom || null
    // A row whose dates already are the typed ones has nothing left to save.
    const edits = rows.flatMap((r) => {
      const endedOn = r.ended_on === null ? null : newTo || null
      if (r.started_on === startedOn && r.ended_on === endedOn) return []
      return [{
        id: r.id, employee_id: r.employee_id, detachment_id: r.detachment_id, detachment_name: r.detachment_name, merged_away: r.merged_away,
        expected: { started_on: r.started_on, ended_on: r.ended_on }, started_on: startedOn, ended_on: endedOn,
      }]
    })
    write(() => edit!.correct(edits), (res) => {
      onChanged?.()
      const { failed, reread } = res.data
      // Some rows may have saved: the ones that did not say why, and what was typed stays. A saved row now holds its new dates.
      if (failed.length === 0) setEditing(null)
      else {
        const unsaved = new Set(failed.map((f) => f.id))
        const saved = new Map(edits.filter((x) => !unsaved.has(x.id)).map((x) => [x.id, { started_on: x.started_on, ended_on: x.ended_on }]))
        setEditing((cur) => cur && { ...cur, rows: cur.rows.map((r) => ({ ...r, ...saved.get(r.id) })) })
        setError([...new Set(failed.map((f) => f.error))].join(' '))
      }
      if (reread) void safeRefresh()
    })
  }

  function add(e: React.FormEvent) {
    e.preventDefault()
    if (!siteId) { setError('Choose the site.'); return }
    write(() => edit!.add({ siteId, position, startedOn: from || null, endedOn: to }), () => {
      onChanged?.()
      setAdding(false)
      setPosition('')
      setSiteId('')
      setFrom('')
      setTo('')
    })
  }

  function startCorrecting(line: Line) {
    setError(null)
    setAdding(false)
    setEditing({
      title: `${line.position} · ${line.sites.join(', ')}`, current: line.endedOn === null, rows: line.rows,
      from: line.startedOn ?? '', to: line.endedOn ?? '',
    })
  }

  const guard = guardPeriod(history.periods, history.joinedOn, history.supervisorSince)
  const lines = [
    ...positionLines(history.periods).map((l) => ({
      key: `${l.position}|${l.startedOn}|${l.endedOn}`, position: l.position, sites: l.sites.join(', '), from: l.startedOn, to: l.endedOn,
      current: l.endedOn === null, source: sourceText(l, history.userNames), line: l as Line | null,
    })),
    ...(guard ? [{ key: 'guard', position: 'Guard', sites: '', from: guard.startedOn, to: guard.endedOn as string | null, current: false, source: 'Employee record', line: null }] : []),
  ].map((l) => ({ ...l, howLong: sinceAge(l.from, l.to ?? today) ?? '—' }))
  const now = <StatusChip tone="success">Now</StatusChip>
  const correctButton = (l: (typeof lines)[number], className: string) =>
    edit && l.line ? (
      <Button type="button" variant="outline" size="sm" className={className} aria-label={`Correct ${l.position}, ${l.line.sites.join(', ')}`} onClick={() => startCorrecting(l.line!)}>
        Correct
      </Button>
    ) : undefined

  return (
    <div className="space-y-3">
      {edit && !adding && (
        <Button type="button" variant="outline" className={TAP_MD} onClick={() => { setError(null); setEditing(null); setAdding(true) }}>Add an earlier position</Button>
      )}
      {adding && (
        <form onSubmit={add} className="space-y-2 rounded-md border p-3">
          <Label htmlFor="earlier-position">Position</Label>
          <select id="earlier-position" required value={position} onChange={(e) => setPosition(e.target.value)}
            className={cn(TAP_SELECT_MD, 'w-full rounded-md border border-input bg-background px-2 text-base md:text-sm')}>
            <option value="">— Select —</option>
            <PositionOptions />
          </select>
          <p className="text-sm font-medium">Site</p>
          {/* Closed sites too, marked "terminated": an earlier position can be at a site that has since closed. */}
          <DetachmentPicker name="earlier_site" placeholder="Search the site…" searchOpts={ANY_SITE} onChange={(d) => setSiteId(d?.id ?? '')} />
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="earlier-from">From</Label>
              <Input id="earlier-from" type="date" max={today} value={from} onChange={(e) => setFrom(e.target.value)} className={TAP_MD} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="earlier-to">To</Label>
              <Input id="earlier-to" type="date" required max={today} value={to} onChange={(e) => setTo(e.target.value)} className={TAP_MD} />
            </div>
          </div>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={pending} className={TAP_MD}>{pending ? 'Saving…' : 'Save'}</Button>
            <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => setAdding(false)}>Cancel</Button>
          </div>
        </form>
      )}
      {edit && editing && (
        <form onSubmit={correct} className="space-y-2 rounded-md border p-3">
          <p className="break-words text-sm font-semibold">Correct: {editing.title}</p>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="correct-from">From</Label>
              <Input id="correct-from" type="date" autoFocus max={today} value={editing.from} onChange={(e) => setEditing({ ...editing, from: e.target.value })} className={TAP_MD} />
            </div>
            {!editing.current && (
              <div className="space-y-1">
                <Label htmlFor="correct-to">To</Label>
                <Input id="correct-to" type="date" required max={today} value={editing.to} onChange={(e) => setEditing({ ...editing, to: e.target.value })} className={TAP_MD} />
              </div>
            )}
          </div>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={pending} className={TAP_MD}>{pending ? 'Saving…' : 'Save'}</Button>
            <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => setEditing(null)}>Cancel</Button>
          </div>
        </form>
      )}
      {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}
      {lines.length === 0 && <p className="text-sm text-muted-foreground">No positions recorded yet.</p>}
      <div className="space-y-2 md:hidden">
        {lines.map((l) => (
          <ListCard
            key={l.key}
            name={l.position}
            chips={l.current ? [now] : []}
            fact={<>{l.sites && <span className="block text-sm text-foreground">{l.sites}</span>}{date(l.from, 'Not known')} to {date(l.to, 'Today')} · {l.howLong}</>}
            mainAction={correctButton(l, TAP_ALWAYS)}
            details={[{ id: 'source', label: 'Where this came from', value: l.source }]}
          />
        ))}
      </div>
      {lines.length > 0 && (
        <div className="hidden overflow-x-auto rounded-md border md:block">
          <table className="w-full text-sm">
            <thead className="bg-muted text-left text-xs text-muted-foreground">
              <tr>
                {['Position', 'Site', 'From', 'To', 'How long', 'Where this came from'].map((h) => <th key={h} scope="col" className="px-2 py-2 font-semibold">{h}</th>)}
                {edit && <th scope="col"><span className="sr-only">Actions</span></th>}
              </tr>
            </thead>
            <tbody className="divide-y">
              {lines.map((l) => (
                <tr key={l.key} className="align-top">
                  <td className="px-2 py-2"><span className="mr-2 font-semibold">{l.position}</span>{l.current && now}</td>
                  <td className="px-2 py-2">{l.sites || '—'}</td>
                  <td className="whitespace-nowrap px-2 py-2">{date(l.from, 'Not known')}</td>
                  <td className="whitespace-nowrap px-2 py-2">{date(l.to, 'Today')}</td>
                  <td className="whitespace-nowrap px-2 py-2 font-semibold">{l.howLong}</td>
                  <td className="px-2 py-2 text-xs text-muted-foreground">{l.source}</td>
                  {edit && <td className="px-2 py-2 text-right">{correctButton(l, TAP_MD)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
