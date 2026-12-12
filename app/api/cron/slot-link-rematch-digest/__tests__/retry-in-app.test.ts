import { describe, it, expect, vi, beforeEach } from 'vitest'
import { defineInAppRetryContract } from '@/lib/notifications/__tests__/retry-contract'
import { fakeAppSettings } from '@/lib/notifications/__tests__/fake-app-settings'

// #2235: stateful multi-pass runs of the REAL route and digest decision; only the notifier is mocked.
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: unknown) => (req: Request) => (handler as (sb: unknown, r: Request) => unknown)(sb, req),
}))
vi.mock('@/lib/cron-health/registry', () => ({ slotLinkRematchDigest: {} }))
vi.mock('@/lib/datetime/pht', () => ({ todayPHT: () => '2026-10-12' }))
const h = vi.hoisted(() => ({ rowIds: [] as string[] }))
vi.mock('@/lib/slot-linking/load', () => ({
  loadUnlinkedWorklist: async () => h.rowIds.map((rowId) => ({ rowId, tier: 'strong', typedName: 'A', typedPhone: '', storeName: 'S', candidates: [{ fullName: 'B' }] })),
}))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))

const FP_KEY = 'master_lists.slot_link_rematch.last_fingerprint'
let settings = fakeAppSettings()
const sb = {
  from: (t: string) => {
    if (t === 'notification_registry') {
      const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { enabled: true, channels: ['in_app', 'email'] } }) }
      return q
    }
    return settings.from(t)
  },
}

import { GET } from '../route'

const run = () => (GET as unknown as (r: Request) => Promise<Record<string, unknown>>)(new Request('http://x'))

beforeEach(() => {
  vi.clearAllMocks()
  settings = fakeAppSettings()
  h.rowIds = []
})

defineInAppRetryContract({
  name: 'slot-link-rematch-digest',
  cursorKey: FP_KEY,
  getSettings: () => settings,
  notify: notifyAdmins,
  setIds: (ids) => { h.rowIds = ids },
  run,
  cursorFor: (ids) => [...ids].sort().join(','),
  setStyle: true,
})
