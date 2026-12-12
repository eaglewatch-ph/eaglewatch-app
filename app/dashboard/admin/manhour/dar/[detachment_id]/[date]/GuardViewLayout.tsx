// app/dashboard/admin/manhour/dar/[detachment_id]/[date]/GuardViewLayout.tsx
'use client';

import { useMemo } from 'react';
import type { RosterRow } from '@/lib/dar/build-roster';
import { DAR_STATUS_CODES } from '@/lib/dar/status-codes';
import { areaAccent, areaAccentTint } from '@/lib/detachment-areas/palette';

type Guard = { id: string; full_name: string; employee_no: string; guard_code: string | null };

type GroupRow = {
  key: string;
  guardId: string | null;
  guardLabel: string;
  rows: RosterRow[];
  // Primary area for this guard = the area with the minimum area_sort among
  // the guard's grouped (non-null area_id) rows. A guard whose rows are all
  // ungrouped carries nulls here and lands in the "Ungrouped" bucket. This
  // keeps one card per guard even if their posts span multiple areas.
  areaId: string | null;
  areaName: string | null;
  areaSort: number | null;
  areaColor: string | null;
};

type AreaBucket = {
  areaId: string | null;
  areaName: string | null;
  areaSort: number | null;
  areaColor: string | null;
  groups: GroupRow[];
};

const STATUS_LABEL = new Map(DAR_STATUS_CODES.map(s => [s.code, s.label]));

function GuardCard({ g }: { g: GroupRow }) {
  return (
    <div className="border rounded-md p-3 bg-white">
      <div className="font-medium text-sm mb-2">
        {g.guardLabel}
        <span className="text-xs text-zinc-400 ml-1">({g.rows.length} {g.rows.length === 1 ? 'post' : 'posts'})</span>
      </div>
      <ul className="space-y-1.5">
        {g.rows.map((r, i) => (
          <li key={`${r.post_id}-${r.shift}-${i}`} className="text-xs flex items-center justify-between gap-2 border-l-2 border-zinc-200 pl-2">
            <span className="truncate flex-1">
              <span className="font-mono text-zinc-500">{r.shift}</span>{' '}
              {r.post_name}
              {r.is_historical && (
                <span className="ml-1 text-[10px] text-zinc-400" title="This post has been deactivated">
                  (deactivated)
                </span>
              )}
            </span>
            <span className="text-zinc-600">
              {STATUS_LABEL.get(r.status_code as never) ?? r.status_code}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function GuardGrid({ groups }: { groups: GroupRow[] }) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
      {groups.map(g => (
        <GuardCard key={g.key} g={g} />
      ))}
    </div>
  );
}

/**
 * Read-only desktop alternative pivot: one card per guard, listing every
 * (post, shift) they're assigned to today. Useful for admins reviewing who's
 * stretched across multiple posts or who's missing from the roster. To edit a
 * cell, switch back to By-Post view.
 *
 * When the detachment has areas configured, guard cards are additionally
 * bucketed under area subheadings (one card per guard still — a guard is
 * placed under their PRIMARY area, i.e. the area with the lowest area_sort
 * among their rows). Detachments with no areas fall back to the flat
 * alphabetical grid, unchanged.
 */
export function GuardViewLayout(props: { rows: RosterRow[]; guards: Guard[] }) {
  const hasAreas = props.rows.some(r => r.area_id != null);

  const groups = useMemo<GroupRow[]>(() => {
    const byGuard = new Map<string, GroupRow>();
    for (const r of props.rows) {
      const key = r.guard_id ?? `__unassigned__:${r.post_id}:${r.shift}`;
      let group = byGuard.get(key);
      if (!group) {
        const guard = r.guard_id ? props.guards.find(g => g.id === r.guard_id) : null;
        group = {
          key,
          guardId: r.guard_id,
          guardLabel: guard?.full_name ?? (r.guard_id ? `Guard ${r.guard_id.slice(0, 8)}` : '(unassigned)'),
          rows: [],
          areaId: null,
          areaName: null,
          areaSort: null,
          areaColor: null,
        };
        byGuard.set(key, group);
      }
      group.rows.push(r);
      // Track the primary area = the grouped row with the minimum area_sort.
      if (r.area_id != null && (group.areaSort === null || (r.area_sort ?? Infinity) < group.areaSort)) {
        group.areaId = r.area_id;
        group.areaName = r.area_name;
        group.areaSort = r.area_sort;
        group.areaColor = r.area_color;
      }
    }
    return [...byGuard.values()].sort((a, b) => a.guardLabel.localeCompare(b.guardLabel));
  }, [props.rows, props.guards]);

  // NB: this is a one-card-per-guard pivot, so a guard whose posts span two
  // areas appears once, under their primary (lowest-sort) area — By-Guard can
  // therefore omit an area heading that By-Post shows. Accent colors agree with
  // By-Post whenever an area has a stored color (areaAccent returns it verbatim);
  // they can diverge by one palette index only for color-less areas — cosmetic.
  const buckets = useMemo<AreaBucket[]>(() => {
    if (!hasAreas) return [];
    const byArea = new Map<string, AreaBucket>();
    for (const g of groups) {
      const key = g.areaId ?? '__ungrouped__';
      let bucket = byArea.get(key);
      if (!bucket) {
        bucket = { areaId: g.areaId, areaName: g.areaName, areaSort: g.areaSort, areaColor: g.areaColor, groups: [] };
        byArea.set(key, bucket);
      }
      bucket.groups.push(g);
    }
    // Ungrouped (null area_sort) first, then by area_sort ascending — same
    // ordering convention as AreaGroups (By-Post view).
    return [...byArea.values()].sort((a, b) => {
      if (a.areaSort === null && b.areaSort === null) return 0;
      if (a.areaSort === null) return -1;
      if (b.areaSort === null) return 1;
      return a.areaSort - b.areaSort;
    });
  }, [groups, hasAreas]);

  if (groups.length === 0) {
    return <div className="rounded-md border p-6 text-center text-sm text-zinc-500">No roster rows to display.</div>;
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-zinc-500">
        View by Guard is read-only. Switch to By-Post to edit cells.
      </p>
      {hasAreas ? (
        <div className="space-y-4">
          {buckets.map((bucket, i) => {
            // Only real areas get the colored accent subheading. The ungrouped
            // bucket keeps a plain muted label (no accent border / no tint),
            // mirroring how AreaGroups renders ungrouped rows bare. `i` (the
            // accent orderIndex) stays unchanged so real areas' colors line up
            // with AreaGroups/AreaTotals — ungrouped still occupies slot 0.
            if (bucket.areaId == null) {
              return (
                <div key="__ungrouped__">
                  <div className="px-1 py-1.5 mb-2">
                    <span className="text-sm font-medium text-zinc-500">Ungrouped</span>
                  </div>
                  <GuardGrid groups={bucket.groups} />
                </div>
              );
            }
            const accent = areaAccent(bucket.areaColor, i);
            return (
              <div key={bucket.areaId}>
                <div
                  className="flex items-center gap-2 px-3 py-1.5 mb-2 border-l-4 rounded-sm"
                  style={{ borderLeftColor: accent, backgroundColor: areaAccentTint(accent) }}
                >
                  <span className="text-sm font-semibold text-zinc-900">{bucket.areaName}</span>
                </div>
                <GuardGrid groups={bucket.groups} />
              </div>
            );
          })}
        </div>
      ) : (
        <GuardGrid groups={groups} />
      )}
    </div>
  );
}
