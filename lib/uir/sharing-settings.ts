import 'server-only'
import { readSharingSettingRows } from '@/lib/sharing/sharing-settings-core'

export type UirSharingSettings = { enabled: boolean; minRole: 'sa' | 'admin' }

export const UIR_SHARING_ENABLED_KEY = 'uir.public_sharing_enabled'
export const UIR_SHARING_MIN_ROLE_KEY = 'uir.public_sharing_min_role'

/** Pure: derive settings from raw app_settings key→value rows. Default: ON + sa. */
export function parseUirSharingSettings(
  rows: Record<string, string | undefined>,
): UirSharingSettings {
  return {
    enabled: rows[UIR_SHARING_ENABLED_KEY] !== 'false', // only explicit 'false' disables
    minRole: rows[UIR_SHARING_MIN_ROLE_KEY] === 'admin' ? 'admin' : 'sa',
  }
}

/** Pure: may a caller with `isAdmin` share, given settings? (kill-switch checked separately). */
export function canRoleShare(settings: UirSharingSettings, isAdmin: boolean): boolean {
  return settings.minRole === 'admin' ? isAdmin : true
}

/** The org's UIR public-sharing settings, or null when they could not be read (fail closed). */
export async function getUirSharingSettings(opts: { publicPage?: boolean } = {}): Promise<UirSharingSettings | null> {
  const rows = await readSharingSettingRows([UIR_SHARING_ENABLED_KEY, UIR_SHARING_MIN_ROLE_KEY], opts)
  return rows ? parseUirSharingSettings(rows) : null
}
