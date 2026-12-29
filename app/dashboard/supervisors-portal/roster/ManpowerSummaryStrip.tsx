'use client'

// The roster's one-line manpower summary. The full computation table (ManpowerMatrix) opens below it on
// demand; every number, label and state colour here is the table's own.

import { useState } from 'react'
import { computeMddbdo, mddbdoState } from '@/lib/demand/mddbdo'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import ManpowerMatrix, {
  MDDBDO_TOKENS, PoolBanners, SECTION_III_LABEL, STATE_TOKENS,
  fmt, formatDelta, mddbdoInputs, pooledMainName, type ManpowerMatrixData,
} from './ManpowerMatrix'

function Figure({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="flex items-center gap-1.5 text-lg font-bold leading-tight tabular-nums text-foreground">{children}</dd>
    </div>
  )
}

// ewds-ok: the computation table's own state pill (STATE_TOKENS colours), so the two read the same.
const PILL = 'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-bold uppercase tracking-wide'

export default function ManpowerSummaryStrip({
  matrix,
  detachmentId,
  reportDate,
  combinedMode = false,
}: {
  matrix: ManpowerMatrixData
  detachmentId: string
  reportDate: string
  combinedMode?: boolean
}) {
  const [open, setOpen] = useState(false)
  const lacking = STATE_TOKENS[matrix.lackingOrDayoffLabel]
  const relievers = STATE_TOKENS[matrix.relieverDeltaLabel]
  const inputs = mddbdoInputs(matrix)
  const mddbdo = computeMddbdo(inputs)
  const days = MDDBDO_TOKENS[mddbdoState(mddbdo, inputs.K)]

  return (
    <section className="space-y-2" aria-label="Manpower summary">
      {/* The open table shows the same banners itself. */}
      {!open && <PoolBanners matrix={matrix} />}
      <div className="flex flex-wrap items-center justify-between gap-x-8 rounded-xl border bg-card px-4 py-2 shadow-sm">
        <dl className="flex flex-wrap items-center gap-x-8 gap-y-2">
          <Figure label="Required">{matrix.requiredRegularManpower}</Figure>
          <Figure label="On duty">
            {matrix.displayOnDuty}
            {matrix.incoming > 0 && <span className="text-xs font-medium text-muted-foreground">· incoming {matrix.incoming}</span>}
          </Figure>
          {matrix.verdictHidden ? (
            <p className="text-xs italic text-muted-foreground">Pooled with {pooledMainName(matrix)} — no verdict here</p>
          ) : (
            <>
              <Figure label="Lacking / With day-off">
                <span className={`${PILL} ${lacking.pill}`}>{SECTION_III_LABEL[matrix.lackingOrDayoffLabel]}</span>
                <span className={lacking.accent}>{formatDelta(matrix.lackingOrDayoff)}</span>
              </Figure>
              <Figure label="Relievers">
                <span>{matrix.netRequiredRelievers} <span className="text-xs font-medium text-muted-foreground">needed</span></span>
                <span className={`${PILL} ${relievers.pill}`}>{matrix.relieverDeltaLabel}</span>
                <span className={relievers.accent}>{formatDelta(matrix.relieverDelta)}</span>
              </Figure>
              <Figure label="Days between day-offs">
                <span className={days.accent} title={`MDDBDO · ${days.label}`}>{mddbdo === null ? '—' : `${fmt(mddbdo)} Days`}</span>
              </Figure>
            </>
          )}
        </dl>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className={`flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground ${TAP_ALWAYS}`}
        >
          <span className={`transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden>▸</span>
          How this is computed
        </button>
      </div>
      {open && (
        <ManpowerMatrix
          matrix={matrix}
          detachmentId={detachmentId}
          reportDate={reportDate}
          combinedMode={combinedMode}
          incomingApplies
        />
      )}
    </section>
  )
}
