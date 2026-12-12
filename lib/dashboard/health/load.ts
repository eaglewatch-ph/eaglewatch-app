// lib/dashboard/health/load.ts
// Health & Trends per-card loader — mirrors lib/dashboard/anomalies/load.ts.
//
// Each card component awaits getHealthCard(key) for ITS OWN compute, so the ten cards stream
// independently instead of all waiting on the slowest. A rejected compute degrades that one
// card to unavailable: true without crashing the section. Classification filtering via
// canSeeClassification (correct axis — NOT canViewSection per spec §2.2).
//
// WRAPPED IN REACT cache(): per (request, key), so a card rendered twice still computes once.
// Same pattern as getAdminAccess() in lib/admin-rbac/access.ts.

import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canSeeClassification } from '@/lib/dashboard/rbac-visibility'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { computeDonut } from './cards/donut'
import { computeTenure } from './cards/tenure'
import { computeAttrition } from './cards/attrition'
import { computeHiring } from './cards/hiring'
import { computeUniforms } from './cards/uniforms'
import { computeManhourTrend } from './cards/manhour-trend'
import { computeIdofCoverageTrend } from './cards/idof-coverage-trend'
import { computeScorecard } from './cards/compliance-scorecard'
import { computeDarFlexiblePool } from './cards/dar-flexible-pool-compute'
import { computeRecertCompliance } from './cards/recert-compliance'
import type {
  HealthTrendsResult,
  WorkforceDonutData,
  TenureTierData,
  AttritionMixData,
  HiringFunnelData,
  UniformReleasesData,
  ManhourTrendData,
  IdofCoverageTrendData,
  ComplianceScorecardData,
  DarFlexiblePoolData,
  RecertComplianceData,
} from './types'

type CardSpec<T> = {
  classification: import('@/lib/admin-rbac/sections').AdminClassification
  compute: (ctx: { supabase: import('@supabase/supabase-js').SupabaseClient; today: string }) => Promise<T>
  unavailableFallback: T
}

export type HealthCardKey = Exclude<keyof HealthTrendsResult, 'asOfMs'>

function makeUnavailable<T extends { unavailable?: boolean; asOfMs: number }>(
  extra: Omit<T, 'unavailable' | 'asOfMs'>,
): T {
  return { ...extra, unavailable: true, asOfMs: Date.now() } as T
}

// Built per call (not at module load) so each fallback's asOfMs is stamped when it is used,
// as the old all-in-one loader did.
function buildCards() {
  return {
    donut: {
      classification: 'operations' as const,
      compute: computeDonut,
      unavailableFallback: makeUnavailable<WorkforceDonutData>({ segments: [], activeTotal: 0 }),
    },
    tenure: {
      classification: 'operations' as const,
      compute: computeTenure,
      unavailableFallback: makeUnavailable<TenureTierData>({ bands: [], total: 0 }),
    },
    attrition: {
      classification: 'operations' as const,
      compute: computeAttrition,
      unavailableFallback: makeUnavailable<AttritionMixData>({ months: [], totalLast6Mo: 0 }),
    },
    hiring: {
      classification: 'operations' as const,
      compute: computeHiring,
      unavailableFallback: makeUnavailable<HiringFunnelData>({ stages: [], total: 0 }),
    },
    uniforms: {
      classification: 'materials' as const,
      compute: computeUniforms,
      unavailableFallback: makeUnavailable<UniformReleasesData>({
        issuedLast90d: 0, outstanding: 0, outstandingValue: 0, overdueTotal: 0, recentItems: [],
      }),
    },
    manhourTrend: {
      classification: 'manhour' as const,
      compute: computeManhourTrend,
      unavailableFallback: makeUnavailable<ManhourTrendData>({
        points: [], currentDeltaHrs: null, currentLabel: null, currentTemporaryHrs: null,
      }),
    },
    idofCoverage: {
      classification: 'deployment' as const,
      compute: computeIdofCoverageTrend,
      unavailableFallback: makeUnavailable<IdofCoverageTrendData>({
        points: [], latestAuthorized: null, latestDeployed: null, latestCoveragePct: null,
      }),
    },
    scorecard: {
      classification: 'deployment' as const,
      compute: computeScorecard,
      unavailableFallback: makeUnavailable<ComplianceScorecardData>({
        metrics: [], openIasCount: 0, pendingViolationsCount: 0, combinedScore: null,
      }),
    },
    darPool: {
      classification: 'deployment' as const,
      compute: computeDarFlexiblePool,
      unavailableFallback: makeUnavailable<DarFlexiblePoolData>({
        supervisorsCovering: 0, detachmentsCovered: 0, coverageItems: [],
        coverageTotal: 0, mismatchCount: 0, enrolledCount: 0,
      }),
    },
    recertCompliance: {
      classification: 'deployment' as const,
      compute: computeRecertCompliance,
      unavailableFallback: makeUnavailable<RecertComplianceData>({
        rate: null,
        overdueGuards: 0,
        totalGuards: 0,
        sparkline: [],
        deltaPts: null,
      }),
    },
  } satisfies Record<HealthCardKey, CardSpec<unknown>>
}

// One Supabase client per request, shared by every card (the old loader made one too).
const getHealthClient = cache(async () => createClient())

// A card the viewer's classifications can't see resolves to null without computing; a rejected
// compute degrades to that card's unavailable fallback (never throws).
export const getHealthCard = cache(async (key: HealthCardKey): Promise<HealthTrendsResult[HealthCardKey]> => {
  const supabase = await getHealthClient()
  const access = await getAdminAccess()
  const today = getRequestTodayPHT()

  const spec = buildCards()[key] as CardSpec<unknown>
  if (!canSeeClassification(access, spec.classification)) return null

  try {
    return (await spec.compute({ supabase: supabase as any, today })) as HealthTrendsResult[HealthCardKey]
  } catch {
    return spec.unavailableFallback as HealthTrendsResult[HealthCardKey]
  }
}) as <K extends HealthCardKey>(key: K) => Promise<HealthTrendsResult[K]>
