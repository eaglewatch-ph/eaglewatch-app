'use client'

import { useId, useState, useTransition } from 'react'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import type { IdofImportPlan, UnmatchedItem } from '@/lib/idof-import/types'
import { createTerminatedSiteStub, resolveIdofSite } from './actions'
import { cn } from '@/lib/utils'
import { useToday } from '@/lib/datetime/today-context'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import OptionListCombobox from '@/components/managed-combobox/OptionListCombobox'
import type { ManagedOption, OptionListPerms } from '@/lib/option-lists/types'

export default function UnmatchedSites(props: {
  runId: string
  items: UnmatchedItem[]
  cityOptions: ManagedOption[]
  cityPerms: OptionListPerms
  cityDegraded: boolean
  onReplanned: (plan: IdofImportPlan) => void
}) {
  const [pending, startTransition] = useTransition()
  const idBase = useId()
  const [busySite, setBusySite] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // The create action's own validation / server error shows under ITS stub form, not at the top of a long list.
  const [stubError, setStubError] = useState<string | null>(null)
  const [stubSite, setStubSite] = useState<string | null>(null)
  const [stubArea, setStubArea] = useState('NCR')
  const [stubCity, setStubCity] = useState('')
  // A City picker write (add / rename / merge / undo) in flight: Create waits, or the old city is sent.
  const [stubCityBusy, setStubCityBusy] = useState(false)
  // Required and empty by default: the sheet's date is only a hint (an IDOF line isn't proof of when the site closed).
  const [stubEndDate, setStubEndDate] = useState('')
  const today = useToday()

  function run(site: string, fn: () => Promise<{ ok?: true; plan?: IdofImportPlan; error?: string }>, inline = false) {
    setBusySite(site)
    setError(null)
    setStubError(null)
    startTransition(async () => {
      const res = await fn()
      setBusySite(null)
      if (res.error || !res.plan) (inline ? setStubError : setError)(res.error ?? 'Unknown error')
      else { setStubSite(null); props.onReplanned(res.plan) }
    })
  }

  return (
    <details className="rounded-lg border border-purple-200 bg-purple-50/50" open={props.items.length > 0}>
      <summary className="cursor-pointer select-none px-4 py-2 text-sm font-medium">
        ⑤ Unmatched sites — pick the detachment once, remembered forever ({props.items.length})
      </summary>
      {props.items.length === 0 ? (
        <p className="px-4 pb-3 text-sm text-gray-500">Empty.</p>
      ) : (
        <div className="space-y-3 px-4 pb-3">
          {error && <p className="text-sm text-red-600">{error}</p>}
          {props.items.map((u, i) => (
            <div key={u.site} className="rounded-md border bg-white p-3 text-sm">
              <div className="font-medium">
                {u.site}{' '}
                <span className="font-normal text-gray-500">
                  — {u.itemCount} line item(s), sheet line(s) {u.lines.slice(0, 6).join(', ')}{u.lines.length > 6 ? '…' : ''}
                </span>
              </div>
              {u.candidates.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {u.candidates.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      disabled={pending && busySite === u.site}
                      onClick={() => run(u.site, () => resolveIdofSite({ runId: props.runId, site: u.site, detachmentId: c.id }))}
                      className={cn(TAP_MD, 'rounded-full border border-blue-300 bg-blue-50 px-2 py-0.5 text-xs hover:bg-blue-100 disabled:opacity-50')}
                      title={`score ${c.score} (${c.band})`}
                    >
                      {c.name}{c.status === 'terminated' ? ' (terminated)' : ''} · {c.score}
                    </button>
                  ))}
                </div>
              )}
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <div className="min-w-64 flex-1">
                  <DetachmentPicker
                    name={`resolve-${u.site}`}
                    placeholder="Search any detachment (incl. terminated)…"
                    searchOpts={{ activeOnly: false }}
                    onChange={(d) => {
                      if (d) run(u.site, () => resolveIdofSite({ runId: props.runId, site: u.site, detachmentId: d.id }))
                    }}
                  />
                </div>
                <button
                  type="button"
                  onClick={() => { setStubSite(stubSite === u.site ? null : u.site); setStubEndDate(''); setStubError(null) }}
                  className={cn(TAP_MD, 'rounded-md border px-2 py-1 text-xs')}
                >
                  Create as terminated historical site
                </button>
              </div>
              {stubSite === u.site && (
                <div className="mt-2 flex flex-wrap items-end gap-2 rounded-md border border-dashed p-2 text-xs">
                  <label className="flex flex-col gap-1">
                    Area
                    <select value={stubArea} onChange={(e) => setStubArea(e.target.value)} className={cn(TAP_SELECT_MD, 'rounded border px-1.5')}>
                      {['NCR', 'Luzon', 'Visayas', 'Mindanao'].map((a) => <option key={a}>{a}</option>)}
                    </select>
                  </label>
                  {/* A sibling label + the picker's id, never a wrapping <label>: the popover is not portaled, so a wrapping
                      label would re-click the trigger and close it (R-LABEL). One id per unmatched row. */}
                  <div className="flex flex-col gap-1">
                    <label htmlFor={`${idBase}-stub-city-${i}`}>City</label>
                    <OptionListCombobox
                      listKey="city"
                      id={`${idBase}-stub-city-${i}`}
                      ariaLabel="Stub site city"
                      placeholder="Unknown"
                      value={stubCity}
                      onChange={(v) => setStubCity(v)}
                      options={props.cityOptions}
                      canAdd={props.cityPerms.canAdd}
                      canManage={props.cityPerms.canManage}
                      degraded={props.cityDegraded}
                      onBusyChange={setStubCityBusy}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor={`stub-end-date-${u.site}`}>Termination date</label>
                    <input
                      id={`stub-end-date-${u.site}`}
                      type="date"
                      required
                      aria-label="Stub site termination date"
                      value={stubEndDate}
                      max={today}
                      onChange={(e) => setStubEndDate(e.target.value)}
                      className={cn(TAP_MD, 'rounded border px-1.5')}
                    />
                  </div>
                  {u.latestSheetDate && (
                    <div className="basis-full space-y-0.5">
                      <p className="text-xs text-gray-500">
                        Latest IDOF line on the sheet: {u.latestSheetDate}{' '}
                        {u.latestSheetDate > today ? (
                          // A termination date can't be after today, so offering to fill it would only produce a refusal.
                          <span className="text-amber-700">The sheet&apos;s latest line is after today — type the real last day served.</span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setStubEndDate(u.latestSheetDate!)}
                            className={cn(TAP_MD, 'underline')}
                          >
                            Use this
                          </button>
                        )}
                      </p>
                      <p className="text-xs text-gray-500">An IDOF line&apos;s date isn&apos;t proof of when the site closed — use it only if it matches.</p>
                    </div>
                  )}
                  <button
                    type="button"
                    disabled={(pending && busySite === u.site) || !stubEndDate || stubCityBusy}
                    onClick={() => run(u.site, () => createTerminatedSiteStub({ runId: props.runId, site: u.site, area: stubArea, city: stubCity, endDate: stubEndDate }), true)}
                    className={cn(TAP_MD, 'rounded-md bg-purple-600 px-2 py-1 font-medium text-white disabled:opacity-50')}
                  >
                    Create “{u.site}” (terminated)
                  </button>
                  {stubError && <p role="alert" className="basis-full text-xs text-red-600">{stubError}</p>}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </details>
  )
}
