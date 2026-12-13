'use server'

import { createClient } from '@/lib/supabase/server'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { sortRecentActivity, movementActivityLabel, requestActivityLabel } from './panel-data-helpers'

export type EmployeePanelData = {
  pendingMovements: number
  flaggedMovements: number
  pendingRequests: number
  recentActivity: Array<{
    id: string
    /** Plain name ("Request Back to Duty"), already mapped from the raw movement / request key. */
    type: string
    status: 'pending' | 'flagged' | 'needs_review' | 'acknowledged' | 'approved' | 'cancelled' | 'withdrawn' | 'approved_back_to_duty' | 'back_to_duty'
    date: string
  }>
}

export async function getEmployeePanelData(
  employeeId: string,
): Promise<EmployeePanelData | null> {
  const access = await getAdminAccess()
  if (!access || !canViewSection(access, 'human-resources')) return null
  const supabase = await createClient()

  const [movPendingRes, movFlaggedRes, reqRes, recentMovRes, recentReqRes] = await Promise.all([
    (supabase as any)
      .from('guard_movement_reports')
      .select('id', { count: 'exact', head: true })
      .eq('guard_id', employeeId)
      .eq('review_status', 'pending'),

    (supabase as any)
      .from('guard_movement_reports')
      .select('id', { count: 'exact', head: true })
      .eq('guard_id', employeeId)
      .in('review_status', ['flagged', 'needs_review']),

    (supabase as any)
      .from('guard_requests')
      .select('id', { count: 'exact', head: true })
      .eq('subject_guard_id', employeeId)
      .in('status', ['pending', 'flagged']),

    (supabase as any)
      .from('guard_movement_reports')
      .select('id, movement_type, review_status, created_at')
      .eq('guard_id', employeeId)
      .order('created_at', { ascending: false })
      .limit(5),

    (supabase as any)
      .from('guard_requests')
      .select('id, request_type, status, created_at')
      .eq('subject_guard_id', employeeId)
      .order('created_at', { ascending: false })
      .limit(5),
  ])

  if (movPendingRes.error) return null
  if (recentMovRes.error) return null
  if (recentReqRes.error) return null
  if (movFlaggedRes.error) return null
  if (reqRes.error) return null

  const movItems = (recentMovRes.data ?? []).map((m: any) => ({
    id: `mov-${m.id}`,
    type: movementActivityLabel(m.movement_type),
    status: m.review_status as EmployeePanelData['recentActivity'][0]['status'],
    date: m.created_at as string,
  }))
  const reqItems = (recentReqRes.data ?? []).map((r: any) => ({
    id: `req-${r.id}`,
    type: requestActivityLabel(r.request_type),
    status: r.status as EmployeePanelData['recentActivity'][0]['status'],
    date: r.created_at as string,
  }))

  // A missing count is a failed read: the panel shows Retry rather than a false "All clear".
  if (movPendingRes.count == null || movFlaggedRes.count == null || reqRes.count == null) return null

  const recentActivity = sortRecentActivity([...movItems, ...reqItems]).slice(0, 3)

  return {
    pendingMovements: movPendingRes.count,
    flaggedMovements: movFlaggedRes.count,
    pendingRequests: reqRes.count,
    recentActivity,
  }
}
