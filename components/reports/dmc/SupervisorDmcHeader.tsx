'use client'

// The supervisors portal DMC's one slim period bar: title, period select, and "Custom dates" for the two date inputs.
import { useState, type ReactNode } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function SupervisorDmcHeader({ periodSelect, dateControls, error }: {
  periodSelect: ReactNode
  /** The two date inputs and Apply, with the grid's own 15 / 16-day rule. */
  dateControls: ReactNode
  error: string | null
}) {
  const [open, setOpen] = useState(false)
  return (
    <div style={{ backgroundColor: '#0F172A' }} className="px-4 md:px-6 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="mr-auto text-base font-bold text-white">DMC (Detachment Manhour Chart)</h1>
        {periodSelect}
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className={`${TAP_MD} text-sm rounded-lg border border-white/40 px-3 py-2 text-white hover:bg-white/10`}
        >
          Custom dates
        </button>
      </div>
      {open && (
        <div className="mt-2 flex flex-col items-start gap-1.5">
          {dateControls}
          <p className="text-xs text-white/70">
            Pick any Start date — End auto-fills to a 15-day period and is locked to either 15 or 16 days inclusive.
          </p>
          {error && <p role="alert" className="rounded-md bg-danger-bg px-3 py-1 text-xs text-danger-fg">{error}</p>}
        </div>
      )}
    </div>
  )
}
