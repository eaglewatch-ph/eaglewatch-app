import 'server-only'
import { readSharingSettingRows } from '@/lib/sharing/sharing-settings-core'

export type CiSharingSettings = { enabled: boolean; minRole: 'sa' | 'admin' }

export const CI_SHARING_ENABLED_KEY = 'critical_incidents.public_sharing_enabled'
export const CI_SHARING_MIN_ROLE_KEY = 'critical_incidents.public_sharing_min_role'

/** Pure: derive settings from raw app_settings key→value rows. Default: ON + sa. */
export function parseCiSharingSettings(
  rows: Record<string, string | undefined>,
): CiSharingSettings {
  return {
    enabled: rows[CI_SHARING_ENABLED_KEY] !== 'false', // only explicit 'false' disables
    minRole: rows[CI_SHARING_MIN_ROLE_KEY] === 'admin' ? 'admin' : 'sa',
  }
}

/** Pure: may a caller with `isAdmin` share, given settings? (kill-switch checked separately). */
export function canRoleShare(settings: CiSharingSettings, isAdmin: boolean): boolean {
  return settings.minRole === 'admin' ? isAdmin : true
}

/** The org's CI public-sharing settings, or null when they could not be read (fail closed). */
export async function getCiSharingSettings(opts: { publicPage?: boolean } = {}): Promise<CiSharingSettings | null> {
  const rows = await readSharingSettingRows([CI_SHARING_ENABLED_KEY, CI_SHARING_MIN_ROLE_KEY], opts)
  return rows ? parseCiSharingSettings(rows) : null
}
