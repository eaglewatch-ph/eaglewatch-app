'use client'
// app/dashboard/admin/training/dashboard/TrainingModuleChips.tsx
//
// Per-module pending-count chip row for the HR Training Dashboard. Rendered in
// the list, between the result line and the sections.
//
// Clicking a chip sets `?module=<id>`; clicking the active chip clears it. The
// filter is applied CLIENT-SIDE by TrainingDashboardClient (the full row set is
// already in memory), so a chip click is instant — no RSC round-trip. Metrics +
// CSV export still follow the chips: metrics are recomputed in the client and
// the export action receives the live filter params.
//
// Counts are computed BEFORE the module filter narrows the row set, so every
// chip keeps a stable count you can compare against its siblings while one is
// active. A module everyone has finished stays visible at 0 rather than
// disappearing, so "who still owes me Use of Force?" and "is anyone left?" are
// the same glance.
//
// Track (curriculum) filtering: when more than one curriculum is on screen and
// the parent wires `onTrackToggle`, each curriculum's group label becomes a
// clickable Track chip (`?track=<curriculumId>`) carrying its own pending count
// + completion %. Selecting a track narrows both the row set AND the module
// chips to that curriculum (the parent passes the narrowed `modules`); the
// active track chip stays rendered so the filter can be toggled off in place.

import type { TrainingDashboardModule } from '@/lib/training/dashboard-loader'
import type { BulkNudgeResult } from './nudge-actions'
// Shared with the Refreshers lens — see app/dashboard/admin/training/BulkNudgeButton.tsx.
import BulkNudgeButton from '../BulkNudgeButton'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

/** Per-curriculum rollup over the q/det-scoped rows (BEFORE the track filter
 *  narrows them — same stability rule as the module pending counts). */
export type TrackStat = {
  /** Enrollments in this curriculum not yet complete. */
  pending: number
  /** All enrollments in this curriculum on screen. */
  total: number
  /** Percent of `total` that finished — the chip's completion figure. */
  pct: number
}

type Props = {
  modules: TrainingDashboardModule[]
  pendingCounts: Record<string, number>
  activeModuleId: string | null
  onToggle: (moduleId: string | null) => void
  busy?: boolean
  /** curriculumId → pending/total/pct. Presence (with `onTrackToggle`) turns
   *  the curriculum group labels into clickable Track chips. */
  trackStats?: Record<string, TrackStat>
  activeTrackId?: string | null
  onTrackToggle?: (curriculumId: string | null) => void
  /** Track chips render from the UNfiltered module list so sibling tracks stay
   *  visible (and clickable) while one track is active — the module chip rows
   *  themselves render from `modules`, which the parent narrows. */
  allTracks?: { id: string; name: string }[]
  /** "Nudge all pending" — omitted on surfaces without the bulk nudge (the
   *  supervisors' portal, matching the existing bulk-select action's gating). */
  bulkNudge?: {
    /** Guards currently matching the filters — unique count, for the label. */
    guardCount: number
    run: () => Promise<{ ok: true; data: BulkNudgeResult } | { ok: false; error: string }>
    /** Names the pick the run covers, see BulkNudgeButton. */
    scopeKey?: string
  }
}

export default function TrainingModuleChips({
  modules, pendingCounts, activeModuleId, onToggle, busy, bulkNudge,
  trackStats, activeTrackId, onTrackToggle, allTracks,
}: Props) {
  if (modules.length === 0 && !activeTrackId) return null

  // Group by curriculum, preserving the loader's position ordering within each
  // group. The curriculum label only renders when more than one is on screen — a
  // single-curriculum dashboard (the common case) stays a flat chip row.
  //
  // ONE group per curriculum, not one per adjacent run: the loader sorts modules
  // by `position` ACROSS curricula, and every track has a module at position 1,
  // 2, 3…, so the curricula interleave. Coalescing only adjacent runs therefore
  // emitted several groups sharing a single curriculumId — duplicate React keys,
  // which lets React omit or duplicate whole chip rows (13 such warnings on the
  // 5-curriculum prod dashboard). A Map keyed by curriculum keeps the keys
  // unique, renders each label once, and preserves first-seen curriculum order.
  const byCurriculum = new Map<string, { curriculumId: string; curriculumName: string; modules: TrainingDashboardModule[] }>()
  for (const m of modules) {
    const g = byCurriculum.get(m.curriculumId)
    if (g) g.modules.push(m)
    else byCurriculum.set(m.curriculumId, { curriculumId: m.curriculumId, curriculumName: m.curriculumName, modules: [m] })
  }
  const groups = [...byCurriculum.values()]
  const showCurriculumLabels = groups.length > 1

  // Track chips render when the parent wires the toggle and there is a real
  // choice to make. Built from `allTracks` (unfiltered), so with a track active
  // — when `modules` collapses to one curriculum — the sibling tracks stay on
  // screen for direct switching instead of forcing a clear-then-pick.
  const trackChips = onTrackToggle && allTracks && allTracks.length > 1 ? allTracks : null
  const anyFilter = Boolean(activeModuleId || activeTrackId)

  return (
    <div
      className="rounded-lg border bg-card p-3"
      aria-busy={busy ? true : undefined}
    >
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {trackChips ? 'Pending by track & module' : 'Pending by module'}
        </h2>
        {anyFilter && (
          <span className="flex flex-wrap items-center gap-3">
            {/* One bulk nudge for whatever the chips currently narrow to —
                module beats track when both are active (the parent computes the
                covered guard set from the SAME filtered rows the table shows). */}
            {bulkNudge && bulkNudge.guardCount > 0 && (
              <BulkNudgeButton guardCount={bulkNudge.guardCount} run={bulkNudge.run} scopeKey={bulkNudge.scopeKey} />
            )}
            {activeModuleId && (
              <button
                type="button"
                onClick={() => onToggle(null)}
                className={cn('text-xs font-medium text-link hover:underline', TAP_MD)}
              >
                Clear module filter
              </button>
            )}
            {activeTrackId && onTrackToggle && (
              <button
                type="button"
                onClick={() => onTrackToggle(null)}
                className={cn('text-xs font-medium text-link hover:underline', TAP_MD)}
              >
                Clear track filter
              </button>
            )}
          </span>
        )}
      </div>
      <div className={`space-y-2 ${busy ? 'opacity-60' : ''}`}>
        {trackChips && (
          <div className="flex flex-wrap items-center gap-1.5 border-b pb-2">
            <span className="mr-1 text-xs font-medium text-muted-foreground">Tracks</span>
            {trackChips.map((t) => {
              const st = trackStats?.[t.id]
              const active = activeTrackId === t.id
              const empty = (st?.total ?? 0) === 0
              return (
                <button
                  key={t.id}
                  type="button"
                  aria-pressed={active}
                  // Same rule as module chips: an empty track has nothing to
                  // show, so it stays readable but unclickable — unless it is
                  // the active filter, which must remain clearable.
                  disabled={empty && !active}
                  onClick={() => onTrackToggle!(active ? null : t.id)}
                  title={
                    active
                      ? `Showing only the ${t.name} track — click to clear`
                      : `Show only guards on the ${t.name} track`
                  }
                  className={cn(
                    active
                      ? 'inline-flex min-h-[32px] items-center gap-1.5 rounded-full border border-primary bg-primary px-3 py-1 text-xs font-medium text-primary-foreground'
                      : empty
                        ? 'inline-flex min-h-[32px] items-center gap-1.5 rounded-full border bg-muted px-3 py-1 text-xs font-medium text-muted-foreground'
                        : 'inline-flex min-h-[32px] items-center gap-1.5 rounded-full border border-input bg-card px-3 py-1 text-xs font-medium text-foreground hover:bg-accent',
                    TAP_MD,
                    'md:min-h-[32px]'
                  )}
                >
                  <span>{t.name}</span>
                  {st && (
                    <>
                      <span
                        className={
                          active
                            ? 'rounded-full bg-white/20 px-1.5 tabular-nums'
                            : st.pending === 0
                              ? 'rounded-full bg-muted px-1.5 tabular-nums text-muted-foreground'
                              : 'rounded-full bg-warning-bg px-1.5 tabular-nums text-warning-fg'
                        }
                      >
                        {st.pending}
                      </span>
                      <span className={active ? 'tabular-nums text-primary-foreground' : 'tabular-nums text-muted-foreground'}>
                        {st.pct}%
                      </span>
                      <span className="sr-only">
                        {st.pending === 1 ? 'guard pending' : 'guards pending'} · {st.pct}% of {st.total} complete
                      </span>
                    </>
                  )}
                </button>
              )
            })}
          </div>
        )}
        {groups.map((g) => (
          <div key={g.curriculumId} className="flex flex-wrap items-center gap-1.5">
            {showCurriculumLabels && (
              onTrackToggle ? (
                // The group label doubles as a second entry point to the same
                // track filter — a natural click target when scanning a row.
                <button
                  type="button"
                  onClick={() => onTrackToggle(activeTrackId === g.curriculumId ? null : g.curriculumId)}
                  title={`Show only guards on the ${g.curriculumName} track`}
                  className={cn('mr-1 text-xs font-medium text-muted-foreground hover:text-link hover:underline', TAP_MD)}
                >
                  {g.curriculumName}
                </button>
              ) : (
                <span className="mr-1 text-xs font-medium text-muted-foreground">{g.curriculumName}</span>
              )
            )}
            {g.modules.map((m) => {
              const pending = pendingCounts[m.id] ?? 0
              const active = activeModuleId === m.id
              const empty = pending === 0
              return (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={active}
                  // A 0-pending module has nothing to filter to — leave it
                  // readable as a "done" signal but not clickable, so a click
                  // can't strand the user on an empty table.
                  disabled={empty && !active}
                  onClick={() => onToggle(active ? null : m.id)}
                  title={
                    empty
                      ? `${m.title} — everyone on screen has completed this module`
                      : active
                        ? `Showing only guards pending ${m.title} — click to clear`
                        : `Show only guards pending ${m.title}`
                  }
                  className={cn(
                    active
                      ? 'inline-flex min-h-[32px] items-center gap-1.5 rounded-full border border-primary bg-primary px-3 py-1 text-xs font-medium text-primary-foreground'
                      : empty
                        ? 'inline-flex min-h-[32px] items-center gap-1.5 rounded-full border bg-muted px-3 py-1 text-xs font-medium text-muted-foreground'
                        : 'inline-flex min-h-[32px] items-center gap-1.5 rounded-full border border-input bg-card px-3 py-1 text-xs font-medium text-foreground hover:bg-accent',
                    TAP_MD,
                    'md:min-h-[32px]'
                  )}
                >
                  <span>{m.title}</span>
                  <span
                    className={
                      active
                        ? 'rounded-full bg-white/20 px-1.5 tabular-nums'
                        : empty
                          ? 'rounded-full bg-muted px-1.5 tabular-nums text-muted-foreground'
                          : 'rounded-full bg-warning-bg px-1.5 tabular-nums text-warning-fg'
                    }
                  >
                    {pending}
                  </span>
                  <span className="sr-only">{pending === 1 ? 'guard pending' : 'guards pending'}</span>
                </button>
              )
            })}
          </div>
        ))}
      </div>
    </div>
  )
}
