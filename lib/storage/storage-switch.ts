// The on / off switch of a storage clean-up: the notification_registry row ('admin', <key>), toggled in Settings -> Notifications.
// Strict on purpose: only an existing row whose `enabled` is exactly true is 'on'. A read error throws, so a caller never mistakes
// "could not tell" for an answer.

/** Service-role client, untyped at the boundary like every cron (the generated Database type is stale — see CLAUDE.md). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any

export type StorageSwitch = 'on' | 'off' | 'missing'

export async function readStorageSwitch(sb: AdminClient, key: string): Promise<StorageSwitch> {
  const { data, error } = await sb.from('notification_registry').select('enabled').eq('source', 'admin').eq('key', key).maybeSingle()
  if (error) throw new Error('storage switch could not be read')
  if (!data) return 'missing'
  return data.enabled === true ? 'on' : 'off'
}
