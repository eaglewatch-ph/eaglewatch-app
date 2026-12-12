// lib/map-lenses/types.ts
// Pure, client-safe lens model. NO server imports (icon builders import 'leaflet'
// in their own 'use client' modules, NOT here).
import type { MarkerShape } from '@/app/dashboard/admin/clients/detachments/map/pin-record'

export type LensKey = 'coverage' | 'workforce' | 'trouble' | 'experience' | 'travel'

/** One slice of a donut (a pin's own composition, or a cluster's summed composition). */
export type DonutSegment = { key: string; color: string; count: number }

export type LensPopup = {
  title: string
  subtitle: string
  rows: Array<[string, string]>
  approximate: boolean
}

/** Lens-agnostic plotted pin. Producers (coverage / workforce) fill it in. */
export type LensPin = {
  id: string
  name: string
  lat: number
  lng: number
  shape: MarkerShape // det type → teardrop|diamond (shared across lenses)
  status: string // det status (kept for the command-drawer handoff)
  approximate: boolean
  precision: string | null
  source: string | null
  fillColor: string // lens-encoded pin fill
  composition: DonutSegment[] // this pin's own breakdown (≥1 segment)
  badge: { count: number; color: string } | null // optional corner badge
  faded: boolean // dim (e.g. selected workforce bucket count = 0)
  healthKey?: string // coverage-only: centre tint key; generic path ignores it
  staleRtb?: number // workforce-only: count of RTB guards whose latest movement is >STALE_RTB_DAYS old
  drift?: boolean // drifting: duty window != authorized IDOF hours (PR G)
  hasDataGap?: boolean // data gap: missing tracked detachment fields (PR4)
  /** when drift=true: the last time drift was reconciled (ISO string); null = never reconciled */
  driftReconciledAt?: string | null
  /** coverage-only: on-duty vs authorized for the hover tooltip; absent on other lenses */
  coverage?: { onDuty: number; authorized: number }
  /** coverage-only: covering commander id/name for proximity territory (Map PR8) */
  dcEmployeeId?: string | null
  dcName?: string | null
  /** trouble-only: precomputed bubble radius/color/rawTotal (cross-pin maxTotal
   *  is computed upstream so the icon builder receives ready-to-use values). */
  bubble?: { radius: number; color: string; rawTotal: number }
  /** experience-only: this site's crew average years (0 when crewSize is 0). */
  avgExperienceYears?: number
  /** experience-only: this site's crew average-experience band (ExperienceBand;
   *  kept as `string` here so this pure module doesn't need to import lib/experience). */
  experienceBand?: string
  popup: LensPopup
}

// ── Workforce-specific ──────────────────────────────────────────────
export type WorkforceBucket = 'deployed' | 'tempOut' | 'permOut' | 'rtb'
export type WorkforceCounts = Record<WorkforceBucket, number>
