import { ChartCard } from '@/components/stats/ChartCard'
import { fmtPct, fmtDays, fmtInt } from '@/lib/ci-stats/format'
import type { CiStatsResult } from '@/lib/ci-stats/types'
export function CctvFunnel({ cctv, onViewAll, showTable, onToggleTable }: { cctv: Pick<CiStatsResult['cctv'], 'funnel' | 'lag_form_p50_d' | 'lag_given_p50_d' | 'unknown_dates' | 'given_no_form' | 'by_type'>; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const f = cctv.funnel
  // `form` and `given` are independent booleans -- `given` is NOT a subset of `form`,
  // so "N % of the previous step" used to divide by a population the numerator isn't
  // inside (4 requested / 1 form / 3 given printed "300 % of previous"). `requested_form`
  // / `requested_given` are the properly-nested counts; every share below reads against
  // `requested` -- ONE denominator, because a funnel step is a share of what ENTERED the
  // funnel, not of the step before it.
  //
  // ...and ONE NUMERATOR for the same reason. Each step carried two counts: the
  // independent total (`f.given` — every hand-over in the cohort) and the nested one
  // (`requested_given` — hand-overs against a logged request). The BAR was drawn from the
  // independent count and the LABEL beside it computed from the nested one, so 4 requests
  // with 3 given, 1 of them requested, filled the bar to 75 % next to a label reading
  // 25 %. Every reader of the funnel — bar, label, bold count, table twin, summary,
  // aria-label — now reads `n`, the nested count, and the two ANOMALY rows below carry
  // the difference, so the arithmetic is closed: independent total = nested + no-request.
  const requestedForm = f.requested_form
  const requestedGiven = f.requested_given
  const steps = [
    { k: 'requested', label: 'Requested', n: f.requested },
    { k: 'form', label: 'Request form on file', n: requestedForm },
    { k: 'given', label: 'Recording given to police', n: requestedGiven },
  ]
  const drops = [f.requested - requestedForm, f.requested - requestedGiven]
  const biggest = drops.indexOf(Math.max(...drops)) + 1
  // Two anomalies the nested counts expose but don't explain on their own: a recording
  // handed over with no form (`given_no_form`, already computed server-side), and one
  // handed over with no logged request at all (given but not among `requested_given`).
  // One derivation, reused by the visible line, the table twin, the summary and the
  // aria-label below -- never recomputed per reader.
  const givenNoForm = cctv.given_no_form.length
  const givenNoRequest = f.given - requestedGiven
  // The symmetric case: a request FORM on file with no logged request behind it. Never
  // surfaced before, which is precisely what let the form step's two counts diverge
  // silently — with both anomalies stated, every independent total is reconstructable
  // from the funnel the reader can see.
  const formNoRequest = f.form - requestedForm
  const anomalyParts: string[] = []
  if (givenNoForm) anomalyParts.push(`${fmtInt(givenNoForm)} given with no form on file`)
  if (formNoRequest > 0) anomalyParts.push(`${fmtInt(formNoRequest)} forms with no logged request`)
  if (givenNoRequest > 0) anomalyParts.push(`${fmtInt(givenNoRequest)} given with no logged request`)
  const anomalySentence = anomalyParts.map((p) => `${p[0].toUpperCase()}${p.slice(1)}.`).join(' ')
  // This caveat is the reason a step count can look too low, so it belongs everywhere
  // the counts go. It was rendered in the visible <p> only: not in the role="img"
  // label beside it, and not in the table twin — the two readings that exist precisely
  // for the people who cannot see that paragraph.
  const unknownDatesPart = cctv.unknown_dates ? `${fmtInt(cctv.unknown_dates)} requests carry no step dates (filed before dates were tracked)` : ''
  const table = {
    columns: ['Step', 'Incidents', 'Share of requests'],
    rows: [
      ...steps.map((s, i) => [s.label, fmtInt(s.n), i === 0 ? '—' : fmtPct(s.n, f.requested)]),
      ...(givenNoForm ? [['Given, no form on file', fmtInt(givenNoForm), '—']] : []),
      ...(formNoRequest > 0 ? [['Form on file, no logged request', fmtInt(formNoRequest), '—']] : []),
      ...(givenNoRequest > 0 ? [['Given, no logged request', fmtInt(givenNoRequest), '—']] : []),
      ...(cctv.unknown_dates ? [['No step dates on record', fmtInt(cctv.unknown_dates), '—']] : []),
    ],
  }
  return (
    <ChartCard id="cctv" title="Police CCTV funnel" tag="client" hint={<span>form after {fmtDays(cctv.lag_form_p50_d)} · given after {fmtDays(cctv.lag_given_p50_d)} (median)</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={f.requested ? 'ready' : 'empty'} emptyText="No CCTV requests in this view."
      summary={`${fmtInt(f.requested)} requests → ${fmtInt(requestedForm)} with a form on file → ${fmtInt(requestedGiven)} given to police; the biggest drop is at ${steps[biggest].label.toLowerCase()}.${anomalySentence ? ` ${anomalySentence}` : ''}`}>
      <div className="grid gap-2" role="img" aria-label={[...steps.map((s) => `${s.label} ${fmtInt(s.n)}`), ...anomalyParts, ...(unknownDatesPart ? [unknownDatesPart] : [])].join(', ')}>
        {steps.map((s, i) => (
          <div key={s.k} className="grid grid-cols-[minmax(0,180px)_1fr_120px] items-center gap-2 text-[13px]">
            <span>{s.label}</span>
            <span className="h-6 rounded bg-gray-100"><span className={`block h-full rounded ${i === biggest ? 'bg-amber-600' : 'bg-blue-600'}`} style={{ width: `${f.requested ? (s.n / f.requested) * 100 : 0}%` }} /></span>
            <span className="tabular-nums"><b>{fmtInt(s.n)}</b>{i > 0 && <small className="ml-1 text-gray-500">{fmtPct(s.n, f.requested)} of requests</small>}</span>
          </div>
        ))}
        <p className="text-xs text-gray-500">{anomalySentence}{anomalySentence && ' '}{unknownDatesPart ? `${unknownDatesPart}.` : ''}</p>
      </div>
    </ChartCard>
  )
}
