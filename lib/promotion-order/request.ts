// Request-scoped Promotion Order loading shared by the two preview pages (generateMetadata + page body) and the two PDF
// routes, so one request runs each query set once and every caller maps a failure the same way.
import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { logSlug } from '@/lib/monitoring/log-slug'
import { UUID_RE } from '@/lib/uuid'
import { loadPromotionOrderData } from './format'
import type { PromotionOrderData } from './format-pure'

export type PromotionOrderLoad =
  | { kind: 'ok'; data: PromotionOrderData }
  /** `unassigned`: an employee with no detachment assignment; `detachment`: no requested detachment exists. */
  | { kind: 'not-found'; reason: 'unassigned' | 'detachment' }
  /** A required query failed (already logged). Never render this as an empty order. */
  | { kind: 'failed' }

function logLoadFailure(err: unknown): void {
  console.error('[promotion-order] load failed', { context: logSlug('promotion order load'), error: err })
}

/** Primitive arguments on purpose: `cache()` keys on Object.is, so an array would never dedupe. `idsKey` = ids joined by ",". */
export const loadPromotionOrderCached = cache(
  async (idsKey: string, dateOverride: string | null, fallbackToStoredDate: boolean): Promise<PromotionOrderLoad> => {
    try {
      const data = await loadPromotionOrderData(idsKey.split(','), dateOverride, { fallbackToStoredDate })
      return data ? { kind: 'ok', data } : { kind: 'not-found', reason: 'detachment' }
    } catch (err) {
      if (isNextControlFlowError(err)) throw err
      logLoadFailure(err)
      return { kind: 'failed' }
    }
  },
)

/** UUIDs from a "?dets=a,b" param; anything else is dropped. */
export function parseDetsParam(raw: string | null | undefined): string[] {
  return (raw ?? '').split(',').map((s) => s.trim()).filter((v) => UUID_RE.test(v))
}

/**
 * The per-employee order: the employee's own `promotion_order_date` dates it, and it covers `?dets=` sites or, by default,
 * the employee's first assignment. Used by the employee preview page, its generateMetadata and its PDF route.
 */
export const loadEmployeePromotionOrderCached = cache(
  async (employeeId: string, detsKey: string): Promise<PromotionOrderLoad> => {
    try {
      const supabase = await createClient()
      /* eslint-disable @typescript-eslint/no-explicit-any */
      const { data: profile, error: profileError } = await (supabase as any)
        .from('supervisor_profiles')
        .select('promotion_order_date')
        .eq('employee_id', employeeId)
        .maybeSingle()
      if (profileError) throw profileError

      let detachmentIds = detsKey ? detsKey.split(',') : []
      if (detachmentIds.length === 0) {
        const { data: assignment, error: assignmentError } = await (supabase as any)
          .from('detachment_supervisors')
          .select('detachment_id')
          .eq('employee_id', employeeId)
          .limit(1)
          .maybeSingle()
        /* eslint-enable @typescript-eslint/no-explicit-any */
        if (assignmentError) throw assignmentError
        const detachmentId = (assignment?.detachment_id as string | undefined) ?? null
        if (!detachmentId) return { kind: 'not-found', reason: 'unassigned' }
        detachmentIds = [detachmentId]
      }

      const dateOverride = (profile?.promotion_order_date as string | null) ?? null
      return await loadPromotionOrderCached(detachmentIds.join(','), dateOverride, false)
    } catch (err) {
      if (isNextControlFlowError(err)) throw err
      logLoadFailure(err)
      return { kind: 'failed' }
    }
  },
)
