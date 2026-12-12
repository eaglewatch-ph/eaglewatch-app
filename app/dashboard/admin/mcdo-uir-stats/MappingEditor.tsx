'use client'

// Type mapping editor (plan Task 13): our (colour, type) -> McDo type, chosen from the LIVE choices of McDo's TYPE questions.
// An empty choice holds that type for an SA/admin pick. Saving bumps the mapping version and re-checks every unlocked report of
// that type (server side); locked rows (sent, duplicate, uncertain) never change.
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { MCDO_COLOURS, type McdoColour } from '@/lib/mcdo-form/types'
import { saveTypeMapping } from './actions'
import { useRunner } from './useRunner'
import type { MappingView, TypeChoice } from './types'

const HOLD = ''

function ChoiceSelect({ value, choices, onChange, disabled, label }: {
  value: string | null; choices: TypeChoice[]; onChange: (v: string | null) => void; disabled: boolean; label: string
}) {
  const known = value === null || choices.some((c) => c.value === value)
  return (
    <select
      aria-label={label}
      className="w-full rounded-md border border-gray-300 bg-white px-2 py-1 text-sm disabled:opacity-60"
      value={value ?? HOLD}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value === HOLD ? null : e.target.value)}
    >
      <option value={HOLD}>Hold (an SA or admin picks)</option>
      {!known && value !== null ? <option value={value}>{value} (not on the form now)</option> : null}
      {MCDO_COLOURS.map((colour) => (
        <optgroup key={colour} label={`McDo ${colour}`}>
          {choices.filter((c) => c.colour === colour).map((c) => <option key={c.value} value={c.value}>{c.value}</option>)}
        </optgroup>
      ))}
    </select>
  )
}

function MappingRow({ row, choices, canEdit }: { row: MappingView; choices: TypeChoice[]; canEdit: boolean }) {
  const { busy, run } = useRunner('Save', 'saved', 'mcdo-uir-stats:mapping')
  const [mcdoType, setMcdoType] = useState<string | null>(row.mcdoType)
  const [ongoing, setOngoing] = useState(row.ongoing)
  const [caseClosed, setCaseClosed] = useState(row.caseClosed)
  const [active, setActive] = useState(row.active)
  const dirty = mcdoType !== row.mcdoType || ongoing !== row.ongoing || caseClosed !== row.caseClosed || active !== row.active
  const noChoices = choices.length === 0
  return (
    <tr className="border-t border-gray-100 align-middle">
      <td className="py-1.5 pr-3 text-sm text-gray-900">{row.ourType}</td>
      <td className="py-1.5 pr-3">
        <ChoiceSelect value={mcdoType} choices={choices} onChange={setMcdoType} disabled={!canEdit || noChoices || busy !== null} label={`McDo type for ${row.ourType}`} />
      </td>
      <td className="py-1.5 pr-3 text-center">
        <input type="checkbox" aria-label={`${row.ourType} is ongoing equipment`} checked={ongoing} disabled={!canEdit || busy !== null} onChange={(e) => setOngoing(e.target.checked)} />
      </td>
      <td className="py-1.5 pr-3 text-center">
        <input type="checkbox" aria-label={`${row.ourType} sends as CASE CLOSED`} checked={caseClosed} disabled={!canEdit || busy !== null} onChange={(e) => setCaseClosed(e.target.checked)} />
      </td>
      <td className="py-1.5 pr-3 text-center">
        <input type="checkbox" aria-label={`${row.ourType} mapping is active`} checked={active} disabled={!canEdit || busy !== null} onChange={(e) => setActive(e.target.checked)} />
      </td>
      <td className="py-1.5 text-right">
        <Button
          type="button" size="sm" variant="outline" disabled={!canEdit || !dirty || busy !== null}
          onClick={() => void run('save', () => saveTypeMapping({ id: row.id, ourColour: row.ourColour, ourType: row.ourType, mcdoType, ongoing, caseClosed, active }), 'Mapping saved.')}
        >
          {busy ? 'Saving…' : 'Save'}
        </Button>
      </td>
    </tr>
  )
}

function NewMapping({ choices }: { choices: TypeChoice[] }) {
  const { busy, run } = useRunner('Save', 'saved', 'mcdo-uir-stats:mapping-new')
  const [colour, setColour] = useState<McdoColour>('blue')
  const [ourType, setOurType] = useState('')
  const [mcdoType, setMcdoType] = useState<string | null>(null)
  const [ongoing, setOngoing] = useState(false)
  const [caseClosed, setCaseClosed] = useState(false)
  return (
    <form
      className="mt-4 flex flex-wrap items-end gap-3 rounded-md border border-dashed border-gray-300 p-3"
      onSubmit={async (e) => {
        e.preventDefault()
        const res = await run('new', () => saveTypeMapping({ ourColour: colour, ourType, mcdoType, ongoing, caseClosed, active: true }), 'Mapping added.')
        if (res) { setOurType(''); setMcdoType(null); setOngoing(false); setCaseClosed(false) }
      }}
    >
      <label className="text-xs text-gray-600">Our colour
        <select className="mt-1 block rounded-md border border-gray-300 px-2 py-1 text-sm" value={colour} onChange={(e) => setColour(e.target.value as McdoColour)}>
          {MCDO_COLOURS.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
      </label>
      <label className="text-xs text-gray-600">Our incident type
        <input className="mt-1 block rounded-md border border-gray-300 px-2 py-1 text-sm" value={ourType} maxLength={120} onChange={(e) => setOurType(e.target.value)} />
      </label>
      <div className="min-w-[16rem] flex-1 text-xs text-gray-600">McDo type
        <ChoiceSelect value={mcdoType} choices={choices} onChange={setMcdoType} disabled={choices.length === 0} label="McDo type for the new mapping" />
      </div>
      <label className="flex items-center gap-1 text-xs text-gray-600"><input type="checkbox" checked={ongoing} onChange={(e) => setOngoing(e.target.checked)} /> Ongoing equipment</label>
      <label className="flex items-center gap-1 text-xs text-gray-600"><input type="checkbox" checked={caseClosed} onChange={(e) => setCaseClosed(e.target.checked)} /> Send as CASE CLOSED</label>
      <Button type="submit" size="sm" disabled={busy !== null || ourType.trim() === ''}>{busy ? 'Adding…' : 'Add mapping'}</Button>
    </form>
  )
}

export default function MappingEditor({ mappings, typeChoices, mappingVersion, canEdit }: {
  mappings: MappingView[]; typeChoices: TypeChoice[]; mappingVersion: number; canEdit: boolean
}) {
  return (
    <section aria-labelledby="mcdo-mapping-h" className="rounded-lg border border-gray-200 bg-white p-4">
      <h2 id="mcdo-mapping-h" className="text-base font-semibold text-gray-900">Type mapping <span className="text-xs font-normal text-gray-500">(version {mappingVersion})</span></h2>
      <p className="mt-1 text-sm text-gray-600">
        Which McDo incident type each of our types is sent as. The choices come from McDo&apos;s form itself. Changing a row re-checks every report of that type that has not been sent yet.
      </p>
      <p className="mt-1 text-sm text-gray-600">Ticked types are sent as CASE CLOSED; others as FOR FOLLOW-UP until 30 days old.</p>
      {typeChoices.length === 0 ? (
        <p role="note" className="mt-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">Read McDo&apos;s form first (Form definition card): the choices cannot be listed until it has been read.</p>
      ) : null}
      {MCDO_COLOURS.map((colour) => {
        const rows = mappings.filter((m) => m.ourColour === colour)
        if (rows.length === 0) return null
        return (
          <div key={colour} className="mt-4">
            <h3 className="text-sm font-semibold capitalize text-gray-800">{colour}</h3>
            <table className="mt-1 w-full text-left">
              <thead className="text-xs text-gray-500">
                <tr><th className="pr-3 font-medium">Our type</th><th className="pr-3 font-medium">Sent to McDo as</th><th className="pr-3 text-center font-medium">Ongoing</th><th className="pr-3 text-center font-medium">Send as CASE CLOSED</th><th className="pr-3 text-center font-medium">Active</th><th /></tr>
              </thead>
              <tbody>{rows.map((r) => <MappingRow key={`${r.id}:${r.mcdoType}:${r.ongoing}:${r.caseClosed}:${r.active}`} row={r} choices={typeChoices} canEdit={canEdit} />)}</tbody>
            </table>
          </div>
        )
      })}
      {canEdit ? <NewMapping choices={typeChoices} /> : null}
    </section>
  )
}
