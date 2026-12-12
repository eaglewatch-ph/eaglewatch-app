'use client'

import { useState } from 'react'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { previewSaDmc, printFinalSaDmc, type SaDmcFinalData } from './actions'
import type { SaDmcButton, SaDmcClientKey } from '@/lib/dmc/sa-dmc-state'

const DRIFT_TEXT = {
  changed: 'Hours changed since this DMC was saved — ask the payroll admin to regenerate it.',
  unverifiable: "This saved DMC can't be checked against the current hours — ask the payroll admin.",
  check_failed: "Couldn't check this DMC against the current hours — try again.",
} as const
const INCOMPLETE = 'This saved DMC is incomplete — ask the payroll admin to regenerate it.'
const MISMATCH = 'The saved DMC for this store and period was made for a different client or dates — ask the payroll admin.'
const FIXED_RETRY = 'Something went wrong — try again.'

type Slot = { busy: boolean; error?: string; previewUrl?: string; final?: SaDmcFinalData }

export function SaDmcButtons(props: { clientKey: SaDmcClientKey; detachmentId: string; periodCode: string; periodStart: string; periodEnd: string; buttons: SaDmcButton[] }) {
  const [slots, setSlots] = useState<Record<string, Slot>>({})
  const patch = (key: string, p: Partial<Slot>) => setSlots((s) => ({ ...s, [key]: { ...s[key], busy: false, ...p } }))

  async function preview(b: SaDmcButton) {
    const key = `${b.type}-preview`
    patch(key, { busy: true, error: undefined })
    try {
      const r = await previewSaDmc({ clientKey: props.clientKey, detachmentId: props.detachmentId, periodCode: props.periodCode, periodStart: props.periodStart, periodEnd: props.periodEnd, periodType: b.type })
      if (!r.ok) return patch(key, { busy: false, error: r.error })
      const bytes = Uint8Array.from(atob(r.data.base64), (c) => c.charCodeAt(0))
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
      // Opened as soon as the render lands; a phone that blocks the pop-up still gets the "Open PDF" link.
      const win = window.open(url, '_blank', 'noopener')
      patch(key, { busy: false, previewUrl: win ? undefined : url })
    } catch {
      patch(key, { busy: false, error: FIXED_RETRY })
    }
  }
  async function final(b: SaDmcButton) {
    const key = `${b.type}-final`
    patch(key, { busy: true, error: undefined })
    try {
      const r = await printFinalSaDmc({ clientKey: props.clientKey, detachmentId: props.detachmentId, periodCode: props.periodCode, periodStart: props.periodStart, periodEnd: props.periodEnd, periodType: b.type })
      patch(key, r.ok ? { busy: false, final: r.data } : { busy: false, error: r.error })
    } catch {
      patch(key, { busy: false, error: FIXED_RETRY })
    }
  }

  return (
    <div className="space-y-4">
      {props.buttons.map((b) => {
        const fin = slots[`${b.type}-final`]
        const prev = slots[`${b.type}-preview`]
        const saved = fin?.final ? { at: fin.final.savedAt, by: fin.final.savedBy } : b.saved
        return (
          <div key={b.type} className="rounded border p-3 space-y-2">
            <div className="flex flex-wrap gap-2">
              {b.actions.map((a) => {
                const label = a === 'preview' ? `Preview ${b.type} DMC` : a === 'print-final' ? `Print final ${b.type} DMC` : `Reprint saved ${b.type} DMC`
                const slot = a === 'preview' ? prev : fin
                return (
                  <button key={a} type="button" disabled={slot?.busy} onClick={() => (a === 'preview' ? preview(b) : final(b))}
                    className="rounded bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-60">
                    {label}
                  </button>
                )
              })}
            </div>
            {b.problem === 'mismatch' && <p className="text-sm text-destructive">{MISMATCH}</p>}
            {b.problem === 'bad-path' && <p className="text-sm text-destructive">{INCOMPLETE}</p>}
            {prev?.previewUrl && <a className="text-sm underline" href={prev.previewUrl} target="_blank" rel="noopener">Open PDF</a>}
            {(prev?.error || fin?.error) && <p role="alert" className="text-sm text-destructive">{prev?.error ?? fin?.error}</p>}
            {fin?.final && (
              <div className="space-y-1 text-sm">
                <a className="underline" href={fin.final.url} target="_blank" rel="noopener">Open PDF</a>
                {fin.final.supplementUrl && <> · <a className="underline" href={fin.final.supplementUrl} target="_blank" rel="noopener">Print over-12h supplement</a></>}
              </div>
            )}
            {saved && fin?.final?.record !== 'incomplete' && (
              <p className="text-sm text-muted-foreground">Saved <PhtDateTime value={saved.at} preset="medium" />{saved.by ? ` by ${saved.by}` : ''}</p>
            )}
            {fin?.final?.record === 'incomplete' && <p className="text-sm text-destructive">{INCOMPLETE}</p>}
            {fin?.final?.drift && fin.final.drift !== 'in_sync' && <p className="text-sm text-destructive">{DRIFT_TEXT[fin.final.drift]}</p>}
          </div>
        )
      })}
    </div>
  )
}
