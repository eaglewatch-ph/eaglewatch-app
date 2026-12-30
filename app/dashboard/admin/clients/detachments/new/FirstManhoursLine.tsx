'use client'

// The first Authorized Manhours (IDOF) line, filled in on "Add Detachment". Always an increase; its inputs are prefixed
// (initial-setup.ts) and createDetachment saves it right after the detachment.
import { useEffect, useId, useRef, useState } from 'react'
import { Panel } from '@/components/ui/panel'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { requestDetachmentFormDirty } from '@/lib/detachments/form-dirty'
import { shouldAskAutoClose } from '../[id]/idofs/auto-close-ask'
import { AutoCloseQuestion, IdofCountsGrid, fillShiftCounts, sumShift, type Shift } from '../[id]/idofs/idof-form-parts'
import { FIRST_LINE_PREFIX as P } from './initial-setup'

const INPUT = 'w-full border border-input rounded-lg px-3 py-2 text-base md:text-sm'
const LABEL = 'block text-sm font-medium text-foreground mb-1'

export default function FirstManhoursLine({ required, storeStatus, detachmentStartDate, seedNumGuards }: {
  /** False for a store created as Terminated: the line is then optional. */
  required: boolean
  storeStatus: string
  /** Basic Info's Start Date: the line's follows it until edited here. */
  detachmentStartDate: string
  /** A website inquiry's guard count: prefills that many day-shift guards every day. */
  seedNumGuards?: number | null
}) {
  const uid = useId()
  const fid = (name: string) => `${uid}-${name}`
  const seed = seedNumGuards && seedNumGuards > 0 ? Math.round(seedNumGuards) : 0
  const [postType, setPostType] = useState('permanent')
  const [typedStart, setTypedStart] = useState<string | null>(null)
  const startDate = typedStart ?? detachmentStartDate
  const [endDate, setEndDate] = useState('')
  const [totals, setTotals] = useState({ ds: seed * 7, ns: 0 })
  const box = useRef<HTMLDivElement>(null)
  // A line with counts is saved even when none is required, so it must then be complete too.
  const active = required || totals.ds + totals.ns > 0
  const asks = shouldAskAutoClose({ ledger: [], editingId: null, postType, endDate, storeStatus })
  const countInput = (name: string) => box.current?.querySelector<HTMLInputElement>(`input[name="${P}${name}"]`)

  function recount() {
    const get = (name: string) => countInput(name)?.value
    setTotals({ ds: sumShift(get, 'ds'), ns: sumShift(get, 'ns') })
  }

  // "At least one count above 0" as native validity on the first count box, so Save jumps here like any required field.
  useEffect(() => {
    countInput('mon_ds_count')?.setCustomValidity(
      required && totals.ds + totals.ns === 0 ? 'Enter at least one guard count above 0.' : '')
  }, [required, totals])

  function fill(shift: Shift, mode: 'copy' | 'weekdays') {
    const form = box.current?.closest('form')
    if (!form || !fillShiftCounts(form, shift, mode, P)) return
    recount()
    requestDetachmentFormDirty()
  }

  return (
    <Panel title="First authorized manhours line">
      <div ref={box} className="space-y-4" onChange={recount}>
        <p className="text-sm text-muted-foreground">
          {required
            ? 'Required to save: at least one day or night guard count above 0.'
            : 'Not required for a terminated detachment. Enter guard counts only to record a line.'}
          {' '}More lines, photos and the paper trail can be added on the detachment&apos;s page after saving.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor={fid('post_assignment')} className={LABEL}>Post Assignment{active ? ' *' : ''}</label>
            <input id={fid('post_assignment')} type="text" name={`${P}post_assignment`} required={active}
              defaultValue="General" className={cn(TAP_MD, INPUT)} />
          </div>
          <div>
            <label htmlFor={fid('post_type')} className={LABEL}>Post Type</label>
            <select id={fid('post_type')} name={`${P}post_type`} value={postType}
              onChange={(e) => setPostType(e.target.value)} className={cn(TAP_SELECT_MD, INPUT)}>
              <option value="permanent">Permanent</option>
              <option value="temporary">Temporary</option>
            </select>
          </div>
          <div>
            <label htmlFor={fid('start_date')} className={LABEL}>Line start date{active ? ' *' : ''}</label>
            <input id={fid('start_date')} type="date" name={`${P}start_date`} required={active} value={startDate}
              onChange={(e) => setTypedStart(e.target.value)} className={cn(TAP_MD, INPUT)} />
          </div>
          {postType === 'temporary' && (
            <div>
              <label htmlFor={fid('end_date')} className={LABEL}>Line end date{active ? ' *' : ''}</label>
              <input id={fid('end_date')} type="date" name={`${P}end_date`} required={active} value={endDate}
                min={startDate || undefined} onChange={(e) => setEndDate(e.target.value)} className={cn(TAP_MD, INPUT)} />
            </div>
          )}
          {asks && (
            <div className="sm:col-span-2">
              <AutoCloseQuestion name={`${P}auto_close_when_ended`} helpId={fid('auto_close-help')} />
            </div>
          )}
          <div>
            <label htmlFor={fid('hours_per_day')} className={LABEL}>Hours per day</label>
            <input id={fid('hours_per_day')} type="number" name={`${P}hours_per_day`} min="0.25" max="24" step="0.25"
              defaultValue={12} className={cn(TAP_MD, INPUT)} />
          </div>
          <div>
            <label htmlFor={fid('idof_number')} className={LABEL}>IDOF Number</label>
            <input id={fid('idof_number')} type="text" name={`${P}idof_number`} className={cn(TAP_MD, INPUT)} />
          </div>
          <div>
            <label htmlFor={fid('idof_type')} className={LABEL}>IDOF Type</label>
            <select id={fid('idof_type')} name={`${P}idof_type`} defaultValue="" className={cn(TAP_SELECT_MD, INPUT)}>
              <option value="">— Select —</option>
              <option value="text">Text</option>
              <option value="viber">Viber</option>
              <option value="email">Email</option>
              <option value="logbook">Logbook</option>
              <option value="form">Form</option>
            </select>
          </div>
          <div>
            <label htmlFor={fid('request_date')} className={LABEL}>Request Date</label>
            <input id={fid('request_date')} type="date" name={`${P}request_date`} className={cn(TAP_MD, INPUT)} />
          </div>
        </div>
        <IdofCountsGrid prefix={P} defaultValue={(name) => (name.endsWith('_ds_count') ? seed : 0)}
          totals={totals} onFill={fill} />
        <div>
          <label htmlFor={fid('remarks')} className={LABEL}>Line remarks</label>
          <textarea id={fid('remarks')} name={`${P}remarks`} rows={2} className={cn(TAP_MD, INPUT)} />
        </div>
      </div>
    </Panel>
  )
}
