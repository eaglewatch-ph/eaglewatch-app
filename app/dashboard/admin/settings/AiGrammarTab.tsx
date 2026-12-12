'use client'
import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import type { BudgetState, PilotTesterRead } from '@/lib/ai-grammar/settings'
import { saveAiGrammarMode, saveAiGrammarBudget, releaseUnknownGrammarBatch, addAiGrammarPilotTester, removeAiGrammarPilotTester } from './actions'
import type { GrammarMode } from '@/lib/ai-grammar/modes'
import type { SwitchKey } from '@/lib/ai-grammar/kinds'
import { normalizeBudgetCap, derivePauseFlags, MAX_BUDGET_CAP_USD } from '@/lib/ai-grammar/budget-cap'
import { stuckAgeLabel } from '@/lib/ai-grammar/batch-age'
import { usageDetail, type GrammarUsage } from '@/lib/ai-grammar/usage-line'
import {
  buildAccountUsage, buildMetricsGroups, buildSpendTable, formatCalls, formatFailures, formatSeconds, formatUsd, projectMonthEnd,
  type ApiKeyAccounts, type GrammarMetrics, type GrammarSpendHistory,
} from '@/lib/ai-grammar/metrics'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import type { KeyPoolView } from '@/lib/ai-grammar/key-pool'
import AiGrammarKeySlots from './AiGrammarKeySlots'
import AiGrammarPilotTesters from './AiGrammarPilotTesters'

// Plain data only — this crosses the Server→Client boundary (no functions).
export type AiGrammarSettingsData = {
  seededKeys: SwitchKey[]
  modes: Record<SwitchKey, GrammarMode>
  // Accounts on the pilot-tester list, and the staff accounts the picker can add (no secrets: name, e-mail, roles).
  pilotTesters: PilotTesterRead
  testerCandidates: { userId: string; email: string; fullName: string | null; roles: string[] }[]
  usage: GrammarUsage
  // unavailable: the budget read failed (paused flags are then true, fail-closed).
  budget: { capUsd: number; spendUsd: number; filingPaused: boolean; reviewPaused: boolean; unavailable: boolean }
  // P1-7: the BATCH LIST (id, created_at, reserved), not just an aggregate
  // count — each row gets its own release button below.
  unknownBatches: { batches: { id: string; createdAt: string; reservedUsd: number; ageHours: number }[]; totalReservedUsd: number }
  // Per report type calls / spend / failures / wait this month; { available: false } hides the section.
  metrics: GrammarMetrics
  // Last six PHT months of spend per report type; { available: false } hides the table.
  spendHistory: GrammarSpendHistory
  configured: boolean
  // The two API accounts (plan Task 17): null when unreadable; `enabled: false` (one key) hides the card.
  keyPool?: KeyPoolView | null
  // Pool mode is on (poolEnabled()), independent of whether the view could be read: keeps the report-type card from claiming single-key billing when the read failed.
  poolMode?: boolean
  // Env var NAME (never its value) UIR checks bill: the separate key when set, else the main key.
  uirApiKeyEnv: 'ANTHROPIC_API_KEY' | 'ANTHROPIC_API_KEY_UIR'
  // The Anthropic account each key bills, read server-side from ANTHROPIC_API_KEY_ACCOUNT / ANTHROPIC_API_KEY_UIR_ACCOUNT
  // (kept out of the repo); "main key" / "UIR key" when those are unset.
  apiKeyAccounts: ApiKeyAccounts
}

const OPTIONS: { value: GrammarMode; label: string; hint: string }[] = [
  { value: 'off', label: 'Off', hint: 'No AI calls.' },
  { value: 'pilot', label: 'Super admins and pilot testers (pilot)', hint: 'Only super admins and the pilot testers listed below see it — for testing on live data.' },
  { value: 'on', label: 'Everyone', hint: 'Every eligible user gets it.' },
]

const ROW_META: Record<SwitchKey, { title: string; model: string; group: 'At review' | 'At filing' }> = {
  ci_review: { title: 'Critical Incidents', model: 'Claude Opus 5.5', group: 'At review' },
  uir_review: { title: 'UIRs', model: 'Claude Sonnet 5', group: 'At review' },
  ci_filing: { title: 'Critical Incidents', model: 'Claude Opus 5.5', group: 'At filing' },
  uir_filing: { title: 'UIRs', model: 'Claude Sonnet 5', group: 'At filing' },
  ias_filing: { title: 'IAS records', model: 'Claude Opus 5.5', group: 'At filing' },
  inspection_filing: { title: 'Inspections', model: 'Claude Sonnet 5', group: 'At filing' },
  dar_filing: { title: 'DAR', model: 'Claude Sonnet 5', group: 'At filing' },
}

export default function AiGrammarTab({ data }: { data: AiGrammarSettingsData }) {
  const [modes, setModes] = useState(data.modes)
  const [cap, setCap] = useState(String(data.budget.capUsd))
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [releasedIds, setReleasedIds] = useState<Set<string>>(new Set())
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  // Budget returned by a release, valid only for the `data` snapshot it was
  // taken against: a later re-render with fresh server data (e.g. after a cap
  // save revalidates) supersedes it automatically. (2d, Codex #5)
  const [budgetAfterRelease, setBudgetAfterRelease] = useState<{ base: AiGrammarSettingsData['budget']; value: BudgetState } | null>(null)
  // Same rule for the "Usage this month" rows: a release zeroes the batch's runs, so the
  // rows and forecast are re-read server-side and swapped in with the budget.
  const [metricsAfterRelease, setMetricsAfterRelease] = useState<{ base: GrammarMetrics; value: GrammarMetrics } | null>(null)
  // Same rule for the "Spend by month" table (a release can change this or an earlier month).
  const [spendAfterRelease, setSpendAfterRelease] = useState<{ base: GrammarSpendHistory; value: GrammarSpendHistory } | null>(null)
  const [, startTransition] = useTransition()
  const visibleUnknownBatches = data.unknownBatches.batches.filter((b) => !releasedIds.has(b.id))
  const budget = budgetAfterRelease && budgetAfterRelease.base === data.budget ? budgetAfterRelease.value : data.budget
  const metrics = metricsAfterRelease && metricsAfterRelease.base === data.metrics ? metricsAfterRelease.value : data.metrics
  const spendHistory = spendAfterRelease && spendAfterRelease.base === data.spendHistory ? spendAfterRelease.value : data.spendHistory
  const unavailable = budget.unavailable
  const usageLine = usageDetail(data.usage)
  const spendUsd = budget.spendUsd
  const pause = unavailable ? { filingPaused: true, reviewPaused: true } : derivePauseFlags(budget.capUsd, spendUsd)

  function choose(key: SwitchKey, mode: GrammarMode) {
    if (modes[key] === mode) return
    const prev = modes[key]
    setModes((m) => ({ ...m, [key]: mode }))
    setBusyKey(key)
    startTransition(async () => {
      const r = await saveAiGrammarMode(key, mode)
      setBusyKey(null)
      if (r.error) { setModes((m) => ({ ...m, [key]: prev })); toast.error(r.error) }
      else toast.success('AI grammar setting saved.')
    })
  }

  function saveBudget() {
    if (unavailable) return
    // Convenience only — the server action validates again.
    const v = cap.trim() === '' ? null : normalizeBudgetCap(Number(cap))
    if (!v || !v.ok) { toast.error(v && !v.ok ? v.error : 'Enter a valid budget cap.'); return }
    setBusyKey('__budget__')
    startTransition(async () => {
      const r = await saveAiGrammarBudget(v.capUsd)
      setBusyKey(null)
      if (r.error) toast.error(r.error)
      else { setCap(String(v.capUsd)); toast.success('Budget cap saved.') }
    })
  }

  function releaseBatch(id: string) {
    setBusyKey(id)
    startTransition(async () => {
      const r = await releaseUnknownGrammarBatch(id)
      setBusyKey(null)
      setConfirmingId(null)
      if (r.error) {
        toast.error(r.error)
        // Already settled elsewhere — the server refreshed the list; drop the row now.
        if (r.stale) setReleasedIds((s) => new Set(s).add(id))
      } else {
        setReleasedIds((s) => new Set(s).add(id))
        if (r.budget) setBudgetAfterRelease({ base: data.budget, value: r.budget })
        if (r.metrics) setMetricsAfterRelease({ base: data.metrics, value: r.metrics })
        if (r.spendHistory) setSpendAfterRelease({ base: data.spendHistory, value: r.spendHistory })
        toast.success(`Batch released${typeof r.releasedUsd === 'number' ? ` — $${r.releasedUsd.toFixed(2)} returned to budget` : ''}.`)
      }
    })
  }

  const groups: ('At review' | 'At filing')[] = ['At review', 'At filing']
  // Pool mode: the accounts in "use first" order (the same order the API accounts panel shows).
  const [poolFirst, poolSecond] = data.keyPool?.enabled
    ? data.keyPool.order.map((id) => data.keyPool?.slots.find((sl) => sl.slot === id))
    : []
  const metricGroups = metrics.available ? buildMetricsGroups(metrics.rows, data.seededKeys) : []
  const spendTable = spendHistory.available ? buildSpendTable(spendHistory.months, data.apiKeyAccounts) : null
  const accountUsage = metrics.available ? buildAccountUsage(metrics.rows, data.apiKeyAccounts) : []
  const projection = metrics.available && !unavailable ? projectMonthEnd(spendUsd, budget.capUsd, metrics.month) : null

  return (
    <section className="space-y-6">
      <div>
        <h2 className="text-sm font-semibold text-gray-800">AI grammar check</h2>
        <p className="text-xs text-gray-500">
          Suggests grammar fixes and Taglish→English translations. Only super admins can change these switches.
        </p>
        {!data.configured && (
          <p role="status" className="mt-2 rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900">
            <strong>Not set up yet.</strong> The API key (<code>ANTHROPIC_API_KEY</code>) is missing, so the AI check
            cannot run — these switches have no effect until it is added in Vercel. You can still change them now.
          </p>
        )}
      </div>

      <div className="rounded-lg border border-gray-200 bg-white p-5 space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold text-gray-800">Monthly budget</h3>
          <p className="text-xs text-gray-600">
            {unavailable
              ? 'Budget status unavailable — try again later.'
              : `This month (PHT): ${usageLine.total} checks (${usageLine.breakdown}) · ≈ $${spendUsd.toFixed(2)} of $${budget.capUsd.toFixed(2)}`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label htmlFor="ai-grammar-cap" className="text-xs text-gray-500">Cap (USD)</label>
          <input
            id="ai-grammar-cap"
            type="number" inputMode="decimal" min="0" max={MAX_BUDGET_CAP_USD} step="0.01" value={cap} onChange={(e) => setCap(e.target.value)}
            aria-describedby="ai-grammar-cap-hint"
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (busyKey !== '__budget__') saveBudget() } }}
            className={cn('w-28 rounded border border-gray-300 px-2 py-1 text-sm', TAP_MD)}
          />
          <button type="button" onClick={saveBudget} disabled={busyKey === '__budget__' || unavailable} className={cn('rounded bg-gray-900 px-3 py-1 text-sm text-white disabled:opacity-60', TAP_MD)}>
            Save
          </button>
        </div>
        <p id="ai-grammar-cap-hint" className="text-xs text-gray-500">Default is $50. Up to ${MAX_BUDGET_CAP_USD.toLocaleString('en-US')}, in dollars and cents.</p>
        {unavailable && (
          <p role="status" className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900">
            Budget status unavailable — try again later. Until it comes back, AI checks stay paused to be safe, and the cap cannot be changed.
          </p>
        )}
        {!unavailable && pause.reviewPaused && (
          <p className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-900">
            Paused — monthly AI budget reached. Every check pauses until the 1st of next month (PHT). Approving, editing and rejecting already-cached suggestions still works.
          </p>
        )}
        {!unavailable && !pause.reviewPaused && pause.filingPaused && (
          <p className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900">
            Filing checks paused at 70% of the cap; review checks continue to 100%.
          </p>
        )}
        {visibleUnknownBatches.length > 0 && (
          <div className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900 space-y-2">
            <p>
              {visibleUnknownBatches.length} batch{visibleUnknownBatches.length === 1 ? '' : 'es'} with unknown outcome · ≈ ${visibleUnknownBatches.reduce((n, b) => n + b.reservedUsd, 0).toFixed(2)} reserved.
              These were sent to the AI provider more than 48 hours ago and it never confirmed them. Releasing a batch gives its reserved budget back, and it cannot be undone — so check the Claude Console first and release only if the batch was never submitted or will never be billed.
            </p>
            <ul className="space-y-1">
              {visibleUnknownBatches.map((b) => (
                <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 rounded bg-white/60 px-2 py-1">
                  {confirmingId === b.id ? (
                    <>
                      <span role="alert">Release ${b.reservedUsd.toFixed(2)} reserved for this batch?</span>
                      <span className="flex items-center gap-2">
                        <button
                          type="button" onClick={() => releaseBatch(b.id)} disabled={busyKey === b.id}
                          className={cn('rounded border border-red-400 bg-white px-2 py-1 text-xs font-medium text-red-900 hover:bg-red-50 disabled:opacity-60', TAP_MD)}
                        >
                          {busyKey === b.id ? 'Releasing…' : 'Yes, release'}
                        </button>
                        <button
                          type="button" onClick={() => setConfirmingId(null)} disabled={busyKey === b.id}
                          className={cn('rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-60', TAP_MD)}
                        >
                          Cancel
                        </button>
                      </span>
                    </>
                  ) : (
                    <>
                      <span>
                        <PhtDateTime value={new Date(b.createdAt)} preset="medium" />
                        {' '}({stuckAgeLabel(b.ageHours)})
                        {' · '}${b.reservedUsd.toFixed(2)} reserved
                      </span>
                      <button
                        type="button" onClick={() => setConfirmingId(b.id)} disabled={busyKey !== null}
                        className={cn('rounded border border-amber-400 bg-white px-2 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-60', TAP_MD)}
                      >
                        Release
                      </button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {data.keyPool?.enabled && <AiGrammarKeySlots view={data.keyPool} />}

      <AiGrammarPilotTesters roster={data.pilotTesters} candidates={data.testerCandidates} />

      {metrics.available && (
        <div className="rounded-lg border border-gray-200 bg-white p-5 space-y-3" aria-labelledby="ai-grammar-usage-heading">
          <h3 id="ai-grammar-usage-heading" className="text-sm font-semibold text-gray-800">Usage this month (PHT)</h3>
          {projection && (
            <p className={cn('text-xs', projection.warn ? 'rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-amber-900' : 'text-gray-600')}>
              On track for ≈ {formatUsd(projection.projectedUsd)} of {formatUsd(budget.capUsd)} cap by month end.
            </p>
          )}
          {metricGroups.length === 0 && <p className="text-xs text-gray-500">No AI checks yet this month.</p>}
          {accountUsage.length > 0 && (
            <div className="space-y-2">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-500">By account</h4>
              <ul className="space-y-1" aria-label="Usage by Anthropic account">
                {accountUsage.map((a) => (
                  <li key={a.apiKey} className="rounded-md border border-gray-100 bg-gray-50 px-3 py-2 text-xs text-gray-600">
                    <span className="break-all font-medium text-gray-800">{a.label}</span>
                    <span className="text-gray-500"> · {a.apiKey === 'uir' ? 'UIR key' : 'main key'}</span>
                    <span className="block sm:inline"><span className="hidden sm:inline"> · </span>Spend: {formatUsd(a.costUsd)} · Checks: {a.calls}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {metricGroups.map((g) => (
            <div key={g.stage} className="space-y-2">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-500">{g.heading}</h4>
              <ul className="space-y-2" aria-label={`Usage ${g.heading.toLowerCase()}`}>
                {g.rows.map((r) => (
                  <li key={r.key} className="rounded-md border border-gray-100 bg-gray-50 px-3 py-2">
                    <p className="text-sm font-medium text-gray-800">{r.title}</p>
                    <dl className="mt-1 grid grid-cols-1 gap-x-4 gap-y-1 text-xs text-gray-600 sm:grid-cols-2">
                      <div><dt className="inline text-gray-500">Checks: </dt><dd className="inline">{formatCalls(r.liveCalls, r.batchCalls)}</dd></div>
                      <div><dt className="inline text-gray-500">Spend: </dt><dd className="inline">{formatUsd(r.costUsd)}</dd></div>
                      <div><dt className="inline text-gray-500">Failures: </dt><dd className="inline">{formatFailures(r.failedCalls, r.failedPct)}</dd></div>
                      <div>
                        <dt className="inline text-gray-500">Wait: </dt>
                        <dd className="inline">
                          {r.p50Ms !== null && r.p90Ms !== null
                            ? `about ${formatSeconds(r.p50Ms)} · most within ${formatSeconds(r.p90Ms)}`
                            : 'not enough checks yet'}
                        </dd>
                      </div>
                    </dl>
                  </li>
                ))}
              </ul>
            </div>
          ))}
          <p className="text-xs text-gray-500">
            Wait is AI time per call, for checks you wait on (not overnight batches). A call the AI refuses and retries on a second model counts as two.
          </p>
        </div>
      )}

      {spendTable && (
        <div className="rounded-lg border border-gray-200 bg-white p-5 space-y-3" aria-labelledby="ai-grammar-spend-heading">
          <h3 id="ai-grammar-spend-heading" className="text-sm font-semibold text-gray-800">Spend by month (PHT)</h3>
          {/* Scrolls inside the card, never the page, at phone width. */}
          <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Spend by month, scrollable">
            <table className="w-full min-w-max border-collapse text-xs text-gray-600">
              <thead>
                <tr className="border-b border-gray-200 text-left align-bottom">
                  <th scope="col" className="sticky left-0 bg-white py-1 pr-3 font-medium text-gray-500">Month</th>
                  {spendTable.columns.map((c) => (
                    <th key={c.key} scope="col" className="px-2 py-1 text-right font-medium text-gray-500">
                      {c.title}
                      <span className="block text-[11px] font-normal uppercase tracking-wide text-gray-400">{c.heading}</span>
                    </th>
                  ))}
                  {spendTable.accounts.map((a) => (
                    <th key={a.apiKey} scope="col" className="border-l border-gray-100 px-2 py-1 text-right font-medium text-gray-500">
                      {a.label}
                      <span className="block text-[11px] font-normal uppercase tracking-wide text-gray-400">Account total</span>
                    </th>
                  ))}
                  <th scope="col" className="py-1 pl-2 text-right font-semibold text-gray-700">Total</th>
                </tr>
              </thead>
              <tbody>
                {spendTable.rows.map((row) => (
                  <tr key={row.month} className="border-b border-gray-100 last:border-b-0">
                    <th scope="row" className="sticky left-0 bg-white py-1.5 pr-3 text-left font-medium text-gray-800">{row.label}</th>
                    {spendTable.columns.map((c) => (
                      <td key={c.key} className="px-2 py-1.5 text-right tabular-nums">{formatUsd(row.costs[c.key] ?? 0)}</td>
                    ))}
                    {spendTable.accounts.map((a) => (
                      <td key={a.apiKey} className="border-l border-gray-100 px-2 py-1.5 text-right tabular-nums">{formatUsd(row.accountCosts[a.apiKey])}</td>
                    ))}
                    <td className="py-1.5 pl-2 text-right font-semibold tabular-nums text-gray-800">{formatUsd(row.totalUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {spendTable.columns.length === 0 && <p className="text-xs text-gray-500">No AI checks in the last six months.</p>}
          <p className="text-xs text-gray-500">Live and overnight checks together. Report types with no checks in these six months are left out.</p>
        </div>
      )}

      <div className="rounded-lg border border-gray-200 bg-white p-5 space-y-2">
        <h3 className="text-sm font-semibold text-gray-800">Which API key each report type uses</h3>
        <ul className="space-y-1 text-xs text-gray-600" aria-label="API key per report type">
          {poolFirst && poolSecond ? (
            // Pool mode: every report type draws on both accounts in the order chosen under "API accounts", not on one fixed key.
            <li>
              All report types: both accounts under API accounts, <span className="break-all font-medium text-gray-800">{poolFirst.label}</span> first, then <span className="break-all font-medium text-gray-800">{poolSecond.label}</span> when the first is at its monthly cap
            </li>
          ) : data.poolMode || data.keyPool?.enabled ? (
            // Pool mode, but the account view (or one of its slots) could not be read: say nothing about which account is first.
            <li>All report types: both accounts under API accounts (order unavailable right now)</li>
          ) : (
            <>
              <li>
                UIRs: {data.uirApiKeyEnv === 'ANTHROPIC_API_KEY_UIR'
                  ? <>separate UIR key (<code>ANTHROPIC_API_KEY_UIR</code>) · bills <span className="break-all font-medium text-gray-800">{data.apiKeyAccounts.uir}</span></>
                  : <>main key (<code>ANTHROPIC_API_KEY</code>) — no separate UIR key set · bills <span className="break-all font-medium text-gray-800">{data.apiKeyAccounts.main}</span></>}
              </li>
              <li>Critical Incidents, IAS records, Inspections and DAR: main key (<code>ANTHROPIC_API_KEY</code>) · bills <span className="break-all font-medium text-gray-800">{data.apiKeyAccounts.main}</span></li>
            </>
          )}
        </ul>
      </div>

      {groups.map((group) => {
        const keys = data.seededKeys.filter((k) => ROW_META[k].group === group)
        if (keys.length === 0) return null
        return (
          <div key={group} className="space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">{group}</h3>
            {keys.map((key) => (
              <div key={key} className="rounded-lg border border-gray-200 bg-white p-5 space-y-3">
                <h4 className="text-sm font-semibold text-gray-800">{ROW_META[key].title} <span className="font-normal text-gray-500">· {ROW_META[key].model}</span></h4>
                <div role="radiogroup" aria-label={`${ROW_META[key].title} AI grammar mode`} className="inline-flex flex-wrap rounded-lg border border-gray-300 overflow-hidden">
                  {OPTIONS.map((o) => (
                    <button
                      key={o.value} type="button" role="radio" aria-checked={modes[key] === o.value}
                      disabled={busyKey === key} onClick={() => choose(key, o.value)}
                      className={cn('px-3 py-2 text-sm border-r last:border-r-0 border-gray-300 disabled:opacity-60', TAP_MD,
                        modes[key] === o.value ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-50')}
                    >
                      {o.label}
                    </button>
                  ))}
                </div>
                <p className="text-xs text-gray-500">{OPTIONS.find((o) => o.value === modes[key])?.hint}</p>
              </div>
            ))}
          </div>
        )
      })}
    </section>
  )
}
