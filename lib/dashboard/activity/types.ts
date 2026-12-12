import type { AdminClassification } from '@/lib/admin-rbac/sections'

export type ActivityType =
  | 'movement_filed' | 'movement_acknowledged' | 'movement_flagged' | 'movement_cancelled'
  | 'request_filed' | 'request_approved' | 'request_flagged' | 'request_cancelled'
  | 'biometric_violation' | 'ias_filed' | 'ias_action'
  | 'dar_escalation' | 'employee_departure'
  | 'employee_hired' | 'movement_mounting'
  | 'uir_filed' | 'inspection_submitted' | 'dar_submitted' | 'coverage_granted'
  | 'website_inquiry_converted' | 'website_application_hired'
  | 'augmentation_filed' | 'augmentation_approved' | 'augmentation_completed'

export const ACTIVITY_TYPES: readonly ActivityType[] = [
  'movement_filed','movement_acknowledged','movement_flagged','movement_cancelled',
  'request_filed','request_approved','request_flagged','request_cancelled',
  'biometric_violation','ias_filed','ias_action',
  'dar_escalation','employee_departure',
  'employee_hired','movement_mounting',
  'uir_filed','inspection_submitted','dar_submitted','coverage_granted',
  'website_inquiry_converted','website_application_hired',
  'augmentation_filed','augmentation_approved','augmentation_completed',
] as const

export type ActivityTabKey = 'all' | 'movements' | 'requests' | 'compliance' | 'coverage' | 'reports'

export type ActivityTab = {
  key: ActivityTabKey
  label: string
  types: ActivityType[]      // empty = all
  classification?: AdminClassification
}

export const ACTIVITY_TABS: ActivityTab[] = [
  { key: 'all', label: 'All', types: [] },
  { key: 'movements', label: 'Movements', types: ['movement_filed','movement_acknowledged','movement_flagged','movement_cancelled','movement_mounting'], classification: 'deployment' },
  { key: 'requests', label: 'Requests', types: ['request_filed','request_approved','request_flagged','request_cancelled'], classification: 'deployment' },
  { key: 'compliance', label: 'Compliance', types: ['biometric_violation','ias_filed','ias_action'], classification: 'discipline' },
  { key: 'coverage', label: 'Coverage', types: ['dar_escalation','employee_departure','employee_hired','website_inquiry_converted','website_application_hired','augmentation_filed','augmentation_approved','augmentation_completed'], classification: 'deployment' },
  { key: 'reports', label: 'Reports', types: ['uir_filed','inspection_submitted','dar_submitted','coverage_granted'], classification: 'sa' },
]

export function tabForType(type: ActivityType): ActivityTabKey {
  const tab = ACTIVITY_TABS.find((t) => t.types.includes(type))
  return tab ? tab.key : 'all'
}

// Page sizes shared by the server actions and their client consumers
// (ActivityFeed, ActivityDrawer). The "has more" sentinels compare against
// these — keep one source so they can't drift from the action limits.
export const ACTIVITY_PAGE_SIZE = 50 // loadMoreActivity page
export const ACTIVITY_DRAWER_INITIAL = 30 // loadRecentActivity first page

export type ActivityEvent = {
  id: string
  type: ActivityType
  occurredAt: string
  actorName: string
  title: string
  subtitle?: string
  href: string
  classification: AdminClassification
}
