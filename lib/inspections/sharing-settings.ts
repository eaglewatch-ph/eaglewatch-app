import 'server-only'
import { readSharingSettingRows } from '@/lib/sharing/sharing-settings-core'

export type InspectionSharingSettings = { enabled: boolean; minRole: 'sa' | 'admin' }

export const INSPECTION_SHARING_ENABLED_KEY = 'inspections.public_sharing_enabled'
export const INSPECTION_SHARING_MIN_ROLE_KEY = 'inspections.public_sharing_min_role'

/** Pure: derive settings from raw app_settings key→value rows. Default: ON + sa. */
export function parseInspectionSharingSettings(
  rows: Record<string, string | undefined>,
): InspectionSharingSettings {
  return {
    enabled: rows[INSPECTION_SHARING_ENABLED_KEY] !== 'false', // only explicit 'false' disables
    minRole: rows[INSPECTION_SHARING_MIN_ROLE_KEY] === 'admin' ? 'admin' : 'sa',
  }
}

/** Pure: may a caller with `isAdmin` share, given settings? (kill-switch checked separately). */
export function canRoleShare(settings: InspectionSharingSettings, isAdmin: boolean): boolean {
  return settings.minRole === 'admin' ? isAdmin : true
}

/** The org's Inspection public-sharing settings, or null when they could not be read (fail closed). */
export async function getInspectionSharingSettings(opts: { publicPage?: boolean } = {}): Promise<InspectionSharingSettings | null> {
  const rows = await readSharingSettingRows([INSPECTION_SHARING_ENABLED_KEY, INSPECTION_SHARING_MIN_ROLE_KEY], opts)
  return rows ? parseInspectionSharingSettings(rows) : null
}
