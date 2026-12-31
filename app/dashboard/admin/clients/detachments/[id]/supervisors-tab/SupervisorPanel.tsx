'use client'

// Everything about one person on this detachment, with one Save: position, the two dates and the allowance. The same panel
// adds a person. What was on screen when it opened is sent with the save, so a change made meanwhile is not written over.

import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { StatusChip } from '@/components/ui/status-chip'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { formatAllowance } from '@/lib/allowance/format'
import { POSITION_SHORT, type Position } from '@/lib/allowance/types'
import { standardToNumber } from '@/lib/allowance/status-rule'
import { parseAmount } from '@/lib/allowance/compute-pure'
import { supervisorResultText } from '@/lib/employees/supervisor-results'
import { tenureText } from '@/lib/employees/supervisor-periods'
import { actionFailureText } from '@/lib/ui/failure-text'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { SupervisorOption, TabPersonDetail } from './data'
import { readSupervisorSince } from './load-actions'
import { removeSupervisorAssignment, saveSupervisorAssignment, type AssignmentValues, type SaveAssignmentInput } from './mutations'
import { COMMON_LABELS, PositionOptions, isPosition } from '@/components/employees/position-options'
import { SA, allowanceChip, isSupport, type PersonRow } from './supervisor-rows'
import OneItemSheet from './OneItemSheet'
import { useRecordWrite } from '@/lib/ui/use-record-write'

interface Props {
  detachmentId: string
  detachmentName: string
  today: string
  /** The person being edited; null = adding someone. */
  row: PersonRow | null
  /** Adding: who can be picked (not on the list yet). */
  options: SupervisorOption[]
  /** Adding: already picked (the "Assign" of someone posted here). */
  preset?: SupervisorOption
  /** Dates already loaded, by employee id. */
  people: Record<string, TabPersonDetail>
  onWhy: (employeeId: string) => void
  onClose: () => void
}

interface Values {
  position: string
  shift: string
  label: string
  since: string
  client: string
  agency: string
  standard: string
}

const SELECT = 'w-full rounded-md border border-input bg-background px-2 text-base md:text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-ring'

const positionFor = (p: SupervisorOption | undefined): string =>
  !p ? '' : isPosition(p.position) ? p.position : p.employee_type === 'sa' ? SA : ''

const startValues = (row: PersonRow | null, preset: SupervisorOption | undefined): Values => ({
  position: row ? row.position ?? '' : positionFor(preset) || (preset ? 'Supervisor' : ''),
  shift: row?.shift ?? '',
  label: row?.label ?? '',
  since: row?.supervisorSince ?? '',
  client: row?.stored?.client_subsidized ?? '',
  agency: row?.stored?.agency_subsidized ?? '',
  standard: row?.stored?.standard_override ?? '',
})

const centavos = (n: number) => Math.round(n * 100) / 100
const orNull = (text: string): string | null => text.trim() || null

export default function SupervisorPanel({ detachmentId, detachmentName, today, row, options, preset, people, onWhy, onClose }: Props) {
  // As it was when the panel opened: a reload behind the panel does not move what the save compares against.
  const [seen] = useState(row)
  const [initial] = useState(() => startValues(row, preset))
  const [values, setValues] = useState(initial)
  const [person, setPerson] = useState<SupervisorOption | undefined>(preset)
  const [query, setQuery] = useState('')
  const [positionDate, setPositionDate] = useState(today)
  const [reason, setReason] = useState('')
  const [ticked, setTicked] = useState<string[]>([])
  const [removing, setRemoving] = useState(false)
  const [removeReason, setRemoveReason] = useState('')
  /** Adding: "Supervisor since" on file for the person picked; undefined while it is being read. */
  const [onFile, setOnFile] = useState<string | null | undefined>(undefined)
  const [readError, setReadError] = useState<string | null>(null)
  const [readAttempt, setReadAttempt] = useState(0)
  const { write, pending, error, setError } = useRecordWrite()
  const safeRefresh = useSafeRefresh()

  const set = (patch: Partial<Values>) => setValues((v) => ({ ...v, ...patch }))
  const adding = !seen
  const pickedId = adding ? person?.id : undefined

  useEffect(() => {
    if (!pickedId) return
    let live = true
    setOnFile(undefined)
    setReadError(null)
    readSupervisorSince(detachmentId, pickedId)
      .then((date) => {
        if (!live) return
        setOnFile(date)
        setValues((v) => ({ ...v, since: date ?? '' }))
      })
      .catch((e: unknown) => {
        if (!live) return
        addBreadcrumbLazy('action.rejected', 'detachment-supervisors:read-since')
        setReadError(actionFailureText(e, 'Could not read their Supervisor since date.'))
        if (!isSignedOutRejection(e)) void safeRefresh()
      })
    return () => { live = false }
  }, [detachmentId, pickedId, readAttempt, safeRefresh])

  const name = seen?.name ?? person?.full_name ?? ''
  const status = seen ? seen.status : person?.status
  const noticeSequence = seen ? seen.noticeSequence : person?.awol_notice_sequence
  const position = values.position
  const positionChanged = !adding && position !== initial.position
  const sa = position === SA
  const shift = sa ? '' : values.shift
  // Only the sites where they hold the position being changed are asked about.
  const askSites = positionChanged && initial.position ? seen!.otherSites.filter((s) => s.position === initial.position) : []
  const sites = seen ? seen.otherSites.length + 1 : 1
  const joinedOn = seen ? seen.joinedOn : person ? people[person.id]?.joined_on : undefined

  // ─── Allowance, as typed ───────────────────────────────────────────────────
  const computed = seen?.computed ?? null
  const countedOn = computed?.pool?.kind === 'counted-on-main' ? computed.pool : null
  const included = computed?.pool?.kind === 'main-pooled' ? computed.pool.included_total : 0
  // The standard shown was worked out for the saved position and shift, and from a stored override: once that one's box is
  // emptied, the new standard is only known after saving.
  const overrideEmptied = isSupport(position) && !!initial.standard && !values.standard.trim()
  const standardText = isSupport(position)
    ? values.standard.trim() || (position === initial.position && !overrideEmptied ? computed?.standard ?? null : null)
    : position === initial.position && shift === initial.shift ? computed?.standard ?? null : null
  const standard = standardToNumber(standardText)
  const client = parseAmount(values.client)
  const agency = parseAmount(values.agency)
  const total = client === null && agency === null && !included ? null : centavos((client ?? 0) + (agency ?? 0) + included)
  const excess = total !== null && standard !== null ? centavos(total - standard) : null
  const chip = countedOn ? null : allowanceChip(position, total, excess, standardText)
  const target = standard !== null && client !== null ? centavos(standard - client - included) : null
  const canFill = target !== null && excess !== 0 && !countedOn
  const fillBlocked = canFill && target < 0

  // ─── Save ──────────────────────────────────────────────────────────────────
  function editInput(): SaveAssignmentInput | null {
    const before = seen!
    const changed: SaveAssignmentInput['values'] = {}
    const expected: AssignmentValues = {}
    const change = <K extends keyof AssignmentValues>(key: K, value: AssignmentValues[K], was: AssignmentValues[K]) => {
      changed[key] = value
      expected[key] = was
    }
    if (positionChanged) {
      change('position', position, before.position)
      change('position_since', orNull(positionDate), before.positionSince)
      changed.reason = reason.trim()
    }
    if (shift !== initial.shift) change('shift', orNull(shift), before.shift)
    if (values.label.trim() !== initial.label.trim()) change('promotion_order_label', orNull(values.label), before.label)
    if (values.since !== initial.since) change('supervisor_since', orNull(values.since), before.supervisorSince)
    if (values.client.trim() !== initial.client.trim()) change('client_subsidized', orNull(values.client), before.stored?.client_subsidized ?? null)
    if (values.agency.trim() !== initial.agency.trim()) change('agency_subsidized', orNull(values.agency), before.stored?.agency_subsidized ?? null)
    if (isSupport(position) && values.standard.trim() !== initial.standard.trim()) {
      change('standard_override', orNull(values.standard), before.stored?.standard_override ?? null)
    }
    if (Object.keys(changed).length === 0) return null
    const alsoSites = askSites.filter((s) => ticked.includes(s.detachment_id))
      .map((s) => ({ detachment_id: s.detachment_id, position: s.position, position_since: s.position_since }))
    return { detachmentId, employeeId: before.id, expected, values: changed, ...(alsoSites.length ? { alsoSites } : {}) }
  }

  function addInput(): SaveAssignmentInput {
    const added: SaveAssignmentInput['values'] = { position }
    if (shift) added.shift = shift
    if (values.label.trim()) added.promotion_order_label = values.label.trim()
    if (positionDate) added.position_since = positionDate
    if (values.client.trim()) added.client_subsidized = values.client.trim()
    if (values.agency.trim()) added.agency_subsidized = values.agency.trim()
    if (isSupport(position) && values.standard.trim()) added.standard_override = values.standard.trim()
    // A blank date leaves the one on file alone.
    const sinceSent = !!values.since && values.since !== onFile
    if (sinceSent) added.supervisor_since = values.since
    return {
      detachmentId,
      employeeId: person!.id,
      expected: { assigned: false, ...(sinceSent ? { supervisor_since: onFile ?? null } : {}) },
      values: added,
    }
  }

  function save(e: React.FormEvent) {
    e.preventDefault()
    if (positionChanged && !reason.trim()) {
      setError(supervisorResultText('save_supervisor_assignment', 'reason_needed'))
      return
    }
    const input = adding ? addInput() : editInput()
    if (!input) { onClose(); return }
    write(() => saveSupervisorAssignment(input), onClose)
  }

  function remove() {
    const before = seen!
    write(
      () => removeSupervisorAssignment({
        detachmentId,
        employeeId: before.id,
        expected: { position: before.position, shift: before.shift, promotion_order_label: before.label, position_since: before.positionSince },
        reason: removeReason.trim(),
      }),
      onClose,
    )
    setRemoving(false)
  }

  // ─── Adding: who ───────────────────────────────────────────────────────────
  if (adding && !person) {
    const wanted = query.trim().toLowerCase()
    const matches = options.filter((o) => `${o.full_name ?? ''} ${o.guard_code ?? ''}`.toLowerCase().includes(wanted))
    return (
      <OneItemSheet title="Add supervisor" description={detachmentName} onClose={onClose}>
        <Input autoFocus aria-label="Search by name or guard code" placeholder="Search by name or guard code…" value={query}
          onChange={(e) => setQuery(e.target.value)} className={TAP_MD} />
        <ul className="divide-y rounded-md border">
          {matches.slice(0, 50).map((o) => (
            <li key={o.id}>
              <button type="button" className={cn(TAP_MD, 'block w-full px-3 py-2 text-left text-sm hover:bg-muted')}
                onClick={() => { setPerson(o); setValues((v) => ({ ...v, position: positionFor(o) })) }}>
                {o.full_name ?? 'Unnamed'}{o.guard_code ? ` · #${o.guard_code}` : ''}
                <span className="ml-2 text-xs text-muted-foreground">{o.position}</span>
              </button>
            </li>
          ))}
          {matches.length === 0 && <li className="px-3 py-2 text-sm text-muted-foreground">No one found.</li>}
        </ul>
        {matches.length > 50 && <p className="text-xs text-muted-foreground">Showing 50 of {matches.length}. Type more of the name.</p>}
      </OneItemSheet>
    )
  }

  const readingSince = adding && onFile === undefined

  return (
    <>
      <OneItemSheet title={name} onClose={onClose}
        description={<>{detachmentName}{status && <> <EmployeeStatusPill status={status} noticeSequence={noticeSequence ?? undefined} /></>}</>}>
        <form onSubmit={save} className="space-y-4">
          <h3 className="text-sm font-semibold">Position</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="order-1 space-y-1">
              <Label htmlFor="person-position">Position</Label>
              <select id="person-position" value={position} required={adding} onChange={(e) => set({ position: e.target.value })} className={cn(TAP_SELECT_MD, SELECT)}>
                {!initial.position && <option value="">— Select —</option>}
                <PositionOptions />
              </select>
            </div>
            <div className="order-3 space-y-1 sm:order-2">
              <Label htmlFor="person-shift">Shift</Label>
              {sa ? <p className="py-2 text-sm text-muted-foreground">Roving</p> : (
                <select id="person-shift" value={values.shift} onChange={(e) => set({ shift: e.target.value })} className={cn(TAP_SELECT_MD, SELECT)}>
                  <option value="">—</option>
                  <option value="DS">Day</option>
                  <option value="NS">Night</option>
                </select>
              )}
            </div>
            {(positionChanged || adding) && (
              <div className="order-2 space-y-2 rounded-md border bg-muted p-3 sm:order-3 sm:col-span-2">
                <Label htmlFor="person-position-date">
                  {adding ? 'In this position from which date?' : initial.position ? `Changed from ${initial.position}. From which date?` : 'New position. From which date?'}
                </Label>
                <Input id="person-position-date" type="date" value={positionDate} max={today} onChange={(e) => setPositionDate(e.target.value)} className={cn(TAP_MD, 'bg-background')} />
                {positionChanged && (
                  <>
                    <Label htmlFor="person-reason">Reason (required)</Label>
                    <Textarea id="person-reason" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} className="bg-background" />
                  </>
                )}
                {askSites.length > 0 && (
                  <fieldset className="space-y-1">
                    <legend className="text-sm font-semibold">
                      They are also {POSITION_SHORT[initial.position as Position] ?? initial.position} on {askSites.length} other {askSites.length === 1 ? 'site' : 'sites'}. Change those too?
                    </legend>
                    {askSites.map((s) => (
                      <label key={s.detachment_id} className={cn(TAP_MD, 'flex items-center gap-2 text-sm')}>
                        {/* tap-ok: the wrapping label (TAP_MD) is the real tap target */}
                        <input type="checkbox" checked={ticked.includes(s.detachment_id)}
                          onChange={(e) => setTicked((t) => (e.target.checked ? [...t, s.detachment_id] : t.filter((id) => id !== s.detachment_id)))} />
                        <span className="min-w-0 break-words">{s.detachment_name}</span>
                      </label>
                    ))}
                    <p className="text-xs text-muted-foreground">Starts blank. Only the sites you tick are changed.</p>
                  </fieldset>
                )}
              </div>
            )}
          </div>
          <div className="space-y-1">
            <Label htmlFor="person-label">Position shown on Promotion Order</Label>
            <Input id="person-label" list="person-labels" value={values.label} onChange={(e) => set({ label: e.target.value })} className={TAP_MD} />
            <datalist id="person-labels">{COMMON_LABELS.map((l) => <option key={l} value={l} />)}</datalist>
            <p className="text-xs text-muted-foreground">Leave blank to print the short form of the position.</p>
          </div>

          <h3 className="text-sm font-semibold">Dates</h3>
          <div className="space-y-1">
            <Label htmlFor="person-since">Supervisor since</Label>
            <Input id="person-since" type="date" value={values.since} max={today} disabled={readingSince} onChange={(e) => set({ since: e.target.value })} className={TAP_MD} />
            {adding && onFile && <p className="text-xs text-muted-foreground">On file: <PhtDate ymd={onFile} /></p>}
            <p className="text-xs text-muted-foreground">
              {sites > 1 ? `One date per person. Changing it here changes it on all ${sites} of their sites.` : 'One date per person.'}
            </p>
            {(seen || joinedOn !== undefined) && <p className="text-xs text-muted-foreground"><b>Tenure:</b> {tenureText(joinedOn, values.since || null, today)}</p>}
            {readError && (
              <div role="alert" className="text-sm text-danger-fg">
                <p>{readError}</p>
                <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => setReadAttempt((n) => n + 1)}>Try again</Button>
              </div>
            )}
          </div>

          <h3 className="text-sm font-semibold">Allowance</h3>
          {isSupport(position) && (
            <div className="space-y-1">
              <Label htmlFor="person-standard">Standard amount for this site</Label>
              <Input id="person-standard" inputMode="decimal" autoComplete="off" value={values.standard} onChange={(e) => set({ standard: e.target.value })}
                placeholder={computed?.standard && !seen?.stored?.standard_override ? formatAllowance(computed.standard) : 'Set amount…'} className={TAP_MD} />
              <p className="text-xs text-muted-foreground">Leave blank to use the default rate in Settings.</p>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="person-client">Client pays</Label>
              <Input id="person-client" inputMode="decimal" autoComplete="off" value={values.client} onChange={(e) => set({ client: e.target.value })} className={TAP_MD} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="person-agency">Agency pays</Label>
              <Input id="person-agency" inputMode="decimal" autoComplete="off" value={values.agency} onChange={(e) => set({ agency: e.target.value })} className={TAP_MD} />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
            <div>
              <p className="font-semibold">Total {total === null ? '—' : formatAllowance(String(total))}</p>
              <p className="text-xs text-muted-foreground">
                {countedOn ? `Counted on ${countedOn.mainName}`
                  : position === 'Supervisor Reliever' ? 'Standard: pro-rated'
                  : standardText === null ? (adding || position !== initial.position || shift !== initial.shift || overrideEmptied ? 'The standard is worked out after saving.' : 'Standard —')
                  : `Standard ${formatAllowance(standardText)}${computed && computed.handled !== null && computed.handled >= 0 && !isSupport(position) ? ` for ${computed.handled} guards` : ''}`}
                {computed && !countedOn && standardText !== null && (
                  <> · <button type="button" onClick={() => onWhy(computed.employee_id)} className={cn(TAP_MD, 'text-link underline')}>why?</button></>
                )}
              </p>
              {included > 0 && <p className="text-xs text-muted-foreground">Includes {formatAllowance(String(included))} recorded on sub-detachments.</p>}
            </div>
            {chip && <StatusChip tone={chip.tone} icon="attention">{chip.text}</StatusChip>}
          </div>
          {canFill && (
            <div>
              <button type="button" aria-disabled={fillBlocked || undefined} aria-describedby={fillBlocked ? 'fill-blocked' : undefined}
                onClick={() => { if (!fillBlocked) set({ agency: String(target) }) }}
                className={cn(TAP_MD, 'text-sm text-link underline', fillBlocked && 'cursor-not-allowed opacity-50')}>
                Fill in the agency amount to reach the standard
              </button>
              {/* Permanent text: a phone or a screen reader gets no hover. */}
              {fillBlocked && (
                <p id="fill-blocked" className="text-xs text-warning-fg">
                  Nothing to apply: the recorded amounts{included > 0 ? ' (including the sub-detachments)' : ''} are already above the Standard.
                </p>
              )}
            </div>
          )}

          {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            {seen ? (
              <Button type="button" variant="outline" disabled={pending} onClick={() => setRemoving(true)} className={cn(TAP_MD, 'text-danger-fg')}>Remove from site</Button>
            ) : <span />}
            <span className="flex gap-2">
              <Button type="button" variant="outline" onClick={onClose} className={TAP_MD}>Cancel</Button>
              <Button type="submit" disabled={pending || readingSince} className={TAP_MD}>{pending ? 'Saving…' : 'Save'}</Button>
            </span>
          </div>
        </form>
      </OneItemSheet>
      <ConfirmActionDialog
        open={removing}
        onOpenChange={setRemoving}
        title="Remove from site"
        description={`Remove ${name} from ${detachmentName}? This site will no longer show in their portal.`}
        confirmLabel="Remove"
        confirmVariant="destructive"
        confirmDisabled={!removeReason.trim()}
        onConfirm={remove}
      >
        <div className="space-y-1">
          <Label htmlFor="remove-reason">Reason (required)</Label>
          <Textarea id="remove-reason" rows={2} value={removeReason} onChange={(e) => setRemoveReason(e.target.value)} />
        </div>
      </ConfirmActionDialog>
    </>
  )
}
