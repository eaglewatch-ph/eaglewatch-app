'use client'

// The manual-entry form for Deployment Statistics (PR3). Renders straight
// from the MANUAL_SECTIONS registry (lib/deployment-stats/manual.ts) so the
// form and the server-side validation can never disagree about what is
// enterable. The form is the FULL manual state for the selected day:
// prefilled inputs left intact re-save unchanged, a blanked input deletes
// its manual row, and free-dim (barracks) rows removed from the list are
// sent as blank so their rows are deleted too. A save that would delete any
// stored value (a blanked input, a removed or renamed room) asks first.
//
// Each metric row says how fresh its series is, and each section header
// summarises its stale metrics, so a fresh sibling never hides a stale one
// (freshness comes from the server page: lib/deployment-stats/manual-staleness).

import { useEffect, useMemo, useState, useTransition, type ReactNode } from 'react'
import { useUrlParams } from '@/lib/use-url-params'
import {
  MANUAL_SECTIONS,
  type ManualEntryInput,
  type ManualMetric,
} from '@/lib/deployment-stats/manual'
import {
  freshnessText,
  staleManualMetrics,
  staleSectionSummary,
  type ManualFreshness,
} from '@/lib/deployment-stats/manual-staleness'
import { addDaysPHT } from '@/lib/datetime/pht'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { saveManualStats } from './actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { Panel } from '@/components/ui/panel'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { OctagonAlert } from 'lucide-react'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type ExistingRow = { metric_key: string; dim: string; value: number }
type FreeDimRow = { dim: string; value: string }

const SAVE_FAILED = "Couldn't save. Check your connection and try again."

const inputCls = cn(TAP_MD, 'w-24 text-right')

function fmtValue(v: number): string {
  return String(v)
}

/** The stored values this save would delete, as "metric · dim" labels: an entry that is now blank while a stored
 *  row exists for it (a blanked input - a stored 0 included - or a barracks room that was removed or renamed;
 *  buildEntries sends those blank). Typing 0 is a value, so it never lands here. Auto totals are not inputs. */
function findRemovals(existing: ExistingRow[], entries: ManualEntryInput[]): string[] {
  const stored = new Set(existing.filter((r) => r.dim !== 'total').map((r) => `${r.metric_key} ${r.dim}`))
  const metrics = new Map(MANUAL_SECTIONS.flatMap((s) => s.metrics).map((m) => [m.key, m]))
  const out: string[] = []
  for (const e of entries) {
    if (e.value.trim() !== '' || !stored.has(`${e.metricKey} ${e.dim}`)) continue
    const m = metrics.get(e.metricKey)
    if (!m) continue
    const dimLabel =
      m.kind === 'scalar' ? '' : m.kind === 'fixed' ? (m.dims?.find((d) => d.dim === e.dim)?.label ?? e.dim) : e.dim
    out.push(dimLabel ? `${m.label} · ${dimLabel}` : m.label)
  }
  return out
}

/** One metric's freshness line. A stale metric is marked with a glyph and a screen-reader word, never colour alone. */
function FreshnessLine({
  id,
  f,
  stale,
  today,
}: {
  id: string
  f: ManualFreshness
  stale: boolean
  today: string
}) {
  return (
    <p id={id} className={cn('mt-0.5 text-xs', stale ? 'font-medium text-warning-fg' : 'text-muted-foreground')}>
      {stale && (
        <>
          <span aria-hidden="true">{'⚠ '}</span>
          <span className="sr-only">Stale: </span>
        </>
      )}
      {freshnessText(f, today)}
    </p>
  )
}

export function ManualEntryClient({
  day,
  today,
  existing,
  recentDays,
  focusMetric,
  freshness,
  canEdit,
}: {
  day: string
  today: string
  existing: ExistingRow[]
  recentDays: { day: string; count: number }[]
  focusMetric: string | null
  /** Per-metric freshness from the server; null when the coverage could not be read (no lines then). */
  freshness: ManualFreshness[] | null
  /** Deployment edit right (page: canEditSection(access, 'deployment')). View-only admins
   *  see the values read-only with no Save; saveManualStats already refuses them. */
  canEdit: boolean
}) {
  const { writeParams } = useUrlParams()
  const [pending, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()
  const [message, setMessage] = useState<{ text: string; tone: 'ok' | 'err' } | null>(null)
  // U19: the save waiting on "Remove and save". Kept after the dialog closes so its list does not flash empty.
  const [removalOpen, setRemovalOpen] = useState(false)
  const [removalSave, setRemovalSave] = useState<{ entries: ManualEntryInput[]; removals: string[] }>({
    entries: [],
    removals: [],
  })

  const freshnessByKey = useMemo(
    () => new Map((freshness ?? []).map((f) => [f.metricKey, f])),
    [freshness],
  )
  const staleKeys = useMemo(
    () => new Set(staleManualMetrics(freshness ?? [], today).map((f) => f.metricKey)),
    [freshness, today],
  )

  const existingByKey = useMemo(() => {
    const m = new Map<string, number>()
    for (const r of existing) m.set(`${r.metric_key} ${r.dim}`, r.value)
    return m
  }, [existing])

  // Scalar + fixed-dim inputs, keyed `metric dim`. Auto totals are NOT
  // inputs — the server recomputes them from the dims on every save.
  const [values, setValues] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {}
    for (const section of MANUAL_SECTIONS) {
      for (const m of section.metrics) {
        if (m.kind === 'scalar') {
          const v = existingByKey.get(`${m.key} `)
          init[`${m.key} `] = v === undefined ? '' : fmtValue(v)
        } else if (m.kind === 'fixed') {
          for (const d of m.dims ?? []) {
            const v = existingByKey.get(`${m.key} ${d.dim}`)
            init[`${m.key} ${d.dim}`] = v === undefined ? '' : fmtValue(v)
          }
        }
      }
    }
    return init
  })

  // Free-dim (barracks) rows: the room label IS the stored dim. Prefilled
  // rows removed from the list are remembered so their manual rows get
  // deleted on save.
  const freeDimMetrics = useMemo(
    () => MANUAL_SECTIONS.flatMap((s) => s.metrics).filter((m) => m.kind === 'free-dims'),
    [],
  )
  const [freeRows, setFreeRows] = useState<Record<string, FreeDimRow[]>>(() => {
    const init: Record<string, FreeDimRow[]> = {}
    for (const m of freeDimMetrics) {
      init[m.key] = existing
        .filter((r) => r.metric_key === m.key && r.dim !== 'total')
        .sort((a, b) => a.dim.localeCompare(b.dim))
        .map((r) => ({ dim: r.dim, value: fmtValue(r.value) }))
    }
    return init
  })

  // Deep-linked from a Daily Report encode-now "+": scroll to + ring-flash the
  // field. Mirrors WebsiteLeadHighlighter / GuardRequestHighlighter (rAF-deferred
  // scroll, classList ring add/remove rather than React state, one-shot fade) —
  // goTo() below deletes 'metric' from the URL on any day nav so this never re-fires.
  useEffect(() => {
    if (!focusMetric) return
    const el = document.getElementById(`manual-${focusMetric}`)
    if (!el) return
    let timeoutId: number | undefined
    const raf = requestAnimationFrame(() => {
      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      el.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' })
      el.classList.add('ring-2', 'ring-ring', 'ring-offset-2', 'rounded-md', 'transition')
      // Fade the ring after a few seconds so it reads as a one-shot "here it is".
      timeoutId = window.setTimeout(() => {
        el.classList.remove('ring-2', 'ring-ring', 'ring-offset-2')
      }, 3500)
    })
    return () => {
      cancelAnimationFrame(raf)
      if (timeoutId !== undefined) window.clearTimeout(timeoutId)
    }
  }, [focusMetric])

  function setValue(key: string, dim: string, v: string) {
    setMessage(null)
    setValues((prev) => ({ ...prev, [`${key} ${dim}`]: v }))
  }

  function setFreeRow(key: string, idx: number, patch: Partial<FreeDimRow>) {
    setMessage(null)
    setFreeRows((prev) => ({
      ...prev,
      [key]: prev[key].map((r, i) => (i === idx ? { ...r, ...patch } : r)),
    }))
  }

  function goTo(nextDay: string) {
    if (!nextDay) return
    writeParams((sp) => {
      sp.set('day', nextDay)
      sp.delete('metric') // a day nav consumes the deep link — never re-flash on remount
    })
  }

  function buildEntries(): { entries: ManualEntryInput[] } | { error: string } {
    const entries: ManualEntryInput[] = []
    for (const section of MANUAL_SECTIONS) {
      for (const m of section.metrics) {
        if (m.kind === 'scalar') {
          entries.push({ metricKey: m.key, dim: '', value: values[`${m.key} `] ?? '' })
        } else if (m.kind === 'fixed') {
          for (const d of m.dims ?? []) {
            entries.push({ metricKey: m.key, dim: d.dim, value: values[`${m.key} ${d.dim}`] ?? '' })
          }
        } else {
          const rows = freeRows[m.key] ?? []
          const seen = new Set<string>()
          for (const r of rows) {
            const dim = r.dim.trim()
            if (!dim && !r.value.trim()) continue // an abandoned empty row
            if (!dim) return { error: `${m.label}: a row has a value but no room / series name.` }
            if (seen.has(dim)) return { error: `${m.label}: "${dim}" is listed twice.` }
            seen.add(dim)
            entries.push({ metricKey: m.key, dim, value: r.value })
          }
          // Prefilled rows whose dim no longer appears → blank = delete.
          for (const r of existing) {
            if (r.metric_key === m.key && r.dim !== 'total' && !seen.has(r.dim)) {
              entries.push({ metricKey: m.key, dim: r.dim, value: '' })
            }
          }
        }
      }
    }
    return { entries }
  }

  function save() {
    const built = buildEntries()
    if ('error' in built) {
      setMessage({ text: built.error, tone: 'err' })
      return
    }
    const removals = findRemovals(existing, built.entries)
    if (removals.length > 0) {
      setMessage(null)
      setRemovalSave({ entries: built.entries, removals })
      setRemovalOpen(true)
      return
    }
    persist(built.entries)
  }

  function persist(entries: ManualEntryInput[]) {
    startTransition(async () => {
      try {
        const res = await saveManualStats({ day, entries })
        // The server answered: an ok save revalidates the page itself, but after a returned error an owed recovery refresh (an earlier rejected
        // save that may have committed) must still run.
        const refreshOwed = noteServerReached()
        if (res.ok) {
          setMessage({
            text: `Saved — ${res.written} value${res.written === 1 ? '' : 's'} written` +
              (res.cleared > 0 ? `, ${res.cleared} cleared` : '') + '.',
            tone: 'ok',
          })
        } else {
          setMessage({ text: res.error, tone: 'err' })
          if (refreshOwed) void safeRefresh()
        }
      } catch (e) {
        // A rejected action (dropped connection) must not look like nothing happened.
        addBreadcrumbLazy('action.rejected', 'deployment-stats:manual-save')
        setMessage({ text: actionFailureText(e, SAVE_FAILED), tone: 'err' })
        // The write may have landed with only the reply lost: re-read so `existing` is the stored state. The form keeps what was typed
        // (the page keys this client on `day`). A signed-out rejection wrote nothing: no refresh (a re-read would redirect to /login).
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  return (
    <div className="max-w-3xl space-y-6">
      {/* ── Day picker ──────────────────────────────────────────────────── */}
      <Panel title="Manual entry">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            onClick={() => goTo(addDaysPHT(day, -1))}
            className={TAP_MD}
            aria-label="Previous day"
          >
            ←
          </Button>
          <Input
            type="date"
            value={day}
            min="2026-01-01"
            max={today}
            onChange={(e) => goTo(e.target.value)}
            className={cn(TAP_MD, 'w-auto')}
          />
          <Button
            type="button"
            variant="outline"
            onClick={() => goTo(addDaysPHT(day, 1))}
            disabled={day >= today}
            className={TAP_MD}
            aria-label="Next day"
          >
            →
          </Button>
        </div>
        {existing.length > 0 ? (
          <span className="text-xs text-muted-foreground">
            {existing.length} manual value{existing.length === 1 ? '' : 's'} recorded for this day
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">No manual values for this day yet</span>
        )}
      </div>
      </Panel>

      <p className="text-sm text-muted-foreground">
        Hand-entered counts for the series the app cannot compute — they merge into the
        statistics charts automatically. Leaving an input blank removes its stored value
        for the day.
      </p>

      {/* ── Sections from the registry ──────────────────────────────────── */}
      {MANUAL_SECTIONS.map((section) => {
        // A lone free-dims metric (barracks occupancy) shows its line in the header; every other row carries its own.
        const headerMetric =
          section.metrics.length === 1 && section.metrics[0].kind === 'free-dims' ? section.metrics[0] : null
        const headerFresh = headerMetric ? freshnessByKey.get(headerMetric.key) : undefined
        const summary = headerMetric
          ? null
          : staleSectionSummary(
              section.metrics.filter((m) => staleKeys.has(m.key)).length,
              section.metrics.length,
            )
        const rowFreshness = (m: ManualMetric): ReactNode => {
          const f = freshnessByKey.get(m.key)
          if (!f || headerMetric) return null
          return <FreshnessLine id={`me-${m.key}-fresh`} f={f} stale={staleKeys.has(m.key)} today={today} />
        }
        return (
        <Panel key={section.title} title={section.title}>
          <div className="mb-4">
            {section.note && <p className="text-xs text-muted-foreground">{section.note}</p>}
            {headerMetric && headerFresh && (
              <FreshnessLine
                id={`me-${headerMetric.key}-fresh`}
                f={headerFresh}
                stale={staleKeys.has(headerMetric.key)}
                today={today}
              />
            )}
            {summary && (
              <p className="mt-1 text-xs font-medium text-warning-fg">
                <span aria-hidden="true">{'⚠ '}</span>
                {summary}
              </p>
            )}
          </div>
          <div className="space-y-4">
            {section.metrics.map((m) => (
              <div key={m.key} id={`manual-${m.key}`}>
                {m.kind === 'free-dims' ? (
                  <FreeDimEditor
                    metric={m}
                    freshness={rowFreshness(m)}
                    rows={freeRows[m.key] ?? []}
                    readOnly={!canEdit}
                    onChange={(idx, patch) => setFreeRow(m.key, idx, patch)}
                    onAdd={() => {
                      setMessage(null)
                      setFreeRows((prev) => ({
                        ...prev,
                        [m.key]: [...(prev[m.key] ?? []), { dim: '', value: '' }],
                      }))
                    }}
                    onRemove={(idx) => {
                      setMessage(null)
                      setFreeRows((prev) => ({
                        ...prev,
                        [m.key]: prev[m.key].filter((_, i) => i !== idx),
                      }))
                    }}
                  />
                ) : m.kind === 'scalar' ? (
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <label htmlFor={`me-${m.key}`} className="text-sm text-foreground">
                        {m.label}
                        {m.hint && <span className="block text-xs text-muted-foreground">{m.hint}</span>}
                      </label>
                      {rowFreshness(m)}
                    </div>
                    <Input
                      id={`me-${m.key}`}
                      aria-describedby={freshnessByKey.has(m.key) ? `me-${m.key}-fresh` : undefined}
                      type="number"
                      min={0}
                      inputMode="numeric"
                      value={values[`${m.key} `] ?? ''}
                      readOnly={!canEdit}
                      onChange={(e) => setValue(m.key, '', e.target.value)}
                      className={inputCls}
                    />
                  </div>
                ) : (
                  <FixedDimEditor
                    metric={m}
                    freshness={rowFreshness(m)}
                    describedBy={freshnessByKey.has(m.key) ? `me-${m.key}-fresh` : undefined}
                    values={values}
                    readOnly={!canEdit}
                    onChange={(dim, v) => setValue(m.key, dim, v)}
                  />
                )}
              </div>
            ))}
          </div>
        </Panel>
        )
      })}

      {/* ── Save ────────────────────────────────────────────────────────── */}
      <div className="flex flex-wrap items-center gap-3">
        {canEdit ? (
          <Button type="button" onClick={save} disabled={pending} className={TAP_MD}>
            {pending ? 'Saving…' : `Save for ${day}`}
          </Button>
        ) : (
          <p className="text-sm text-muted-foreground">You can view these figures but not change them.</p>
        )}
        {message?.tone === 'ok' && (
          <span role="status" className="text-sm text-success-fg">
            {message.text}
          </span>
        )}
      </div>
      {message?.tone === 'err' && (
        <Alert variant="destructive">
          <OctagonAlert aria-hidden="true" />
          <AlertDescription className="text-danger-fg">{message.text}</AlertDescription>
        </Alert>
      )}

      {/* ── U19: confirm before a save deletes stored values ─────────────── */}
      <ConfirmActionDialog
        open={removalOpen}
        onOpenChange={setRemovalOpen}
        title="Remove stored values?"
        description={
          <>
            <span className="block">
              {`This will remove ${removalSave.removals.length} stored value${removalSave.removals.length === 1 ? '' : 's'} for ${day}:`}
            </span>
            <span className="mt-2 block max-h-48 overflow-y-auto">
              {removalSave.removals.map((r) => (
                <span key={r} className="block text-foreground">{`• ${r}`}</span>
              ))}
            </span>
          </>
        }
        confirmLabel="Remove and save"
        confirmVariant="destructive"
        pending={pending}
        onConfirm={() => {
          setRemovalOpen(false)
          persist(removalSave.entries)
        }}
      />

      {/* ── Recency strip ───────────────────────────────────────────────── */}
      {recentDays.length > 0 && (
        <Panel title="Days with manual values (last 30)">
          <div className="flex flex-wrap gap-2">
            {recentDays.map((d) => (
              <Button
                key={d.day}
                type="button"
                variant="outline"
                size="sm"
                onClick={() => goTo(d.day)}
                aria-pressed={d.day === day}
                className={cn(TAP_MD, 'text-xs', d.day === day && 'border-primary text-primary')}
              >
                {d.day} · {d.count}
              </Button>
            ))}
          </div>
        </Panel>
      )}
    </div>
  )
}

function FixedDimEditor({
  metric,
  freshness,
  describedBy,
  values,
  readOnly,
  onChange,
}: {
  metric: ManualMetric
  freshness: ReactNode
  describedBy: string | undefined
  values: Record<string, string>
  readOnly: boolean
  onChange: (dim: string, v: string) => void
}) {
  const dims = metric.dims ?? []
  const total = metric.autoTotal
    ? dims.reduce((sum, d) => {
        const v = Number(values[`${metric.key} ${d.dim}`] ?? '')
        return Number.isFinite(v) ? sum + v : sum
      }, 0)
    : null
  const anyValue = dims.some((d) => (values[`${metric.key} ${d.dim}`] ?? '').trim() !== '')

  return (
    <div>
      <div className="text-sm text-foreground">
        {metric.label}
        {metric.hint && <span className="block text-xs text-muted-foreground">{metric.hint}</span>}
      </div>
      {freshness}
      <div className="mt-2 flex flex-wrap gap-3">
        {dims.map((d) => (
          <label key={d.dim} className="flex flex-col gap-1 text-xs text-muted-foreground">
            {d.label}
            <Input
              type="number"
              aria-describedby={describedBy}
              min={0}
              inputMode="numeric"
              value={values[`${metric.key} ${d.dim}`] ?? ''}
              readOnly={readOnly}
              onChange={(e) => onChange(d.dim, e.target.value)}
              className={inputCls}
            />
          </label>
        ))}
        {metric.autoTotal && (
          <div className="flex flex-col gap-1 text-xs text-muted-foreground">
            Total (auto)
            <div className="w-24 rounded-md border border-dashed bg-muted px-2 py-1.5 text-sm text-right text-muted-foreground">
              {anyValue ? total : '—'}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function FreeDimEditor({
  metric,
  freshness,
  rows,
  readOnly,
  onChange,
  onAdd,
  onRemove,
}: {
  metric: ManualMetric
  freshness: ReactNode
  rows: FreeDimRow[]
  readOnly: boolean
  onChange: (idx: number, patch: Partial<FreeDimRow>) => void
  onAdd: () => void
  onRemove: (idx: number) => void
}) {
  return (
    <div>
      <div className="text-sm text-foreground">
        {metric.label}
        {metric.hint && <span className="block text-xs text-muted-foreground">{metric.hint}</span>}
      </div>
      {freshness}
      <div className="mt-2 space-y-2">
        {rows.length === 0 && (
          <p className="text-xs text-muted-foreground">No rooms recorded for this day.</p>
        )}
        {rows.map((r, idx) => (
          <div key={idx} className="flex items-center gap-2">
            <Input
              type="text"
              placeholder="Room / series name"
              value={r.dim}
              maxLength={80}
              readOnly={readOnly}
              onChange={(e) => onChange(idx, { dim: e.target.value })}
              className={cn(TAP_MD, 'flex-1')}
            />
            <Input
              type="number"
              min={0}
              inputMode="numeric"
              placeholder="Count"
              value={r.value}
              readOnly={readOnly}
              onChange={(e) => onChange(idx, { value: e.target.value })}
              className={inputCls}
            />
            {!readOnly && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onRemove(idx)}
                className={TAP_MD}
                aria-label={`Remove ${r.dim || 'row'}`}
              >
                Remove
              </Button>
            )}
          </div>
        ))}
        {!readOnly && (
          <Button type="button" variant="outline" onClick={onAdd} className={TAP_MD}>
            + Add room
          </Button>
        )}
      </div>
    </div>
  )
}
