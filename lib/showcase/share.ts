// lib/showcase/share.ts
//
// Shareable-demo-link codec (spec §7 D2 fold #1). Encodes the showcase view
// state into a URL **hash** fragment (never sent to the server, no RSC
// re-render) so a demo view can be copy-linked or QR-handed to a phone.
// Decode is defensive: any malformed field is dropped, never thrown.
// Pure (no window) — unit-tested.

import { isShowcaseThemeKey, type ShowcaseThemeKey } from './theme'
import { UUID_RE } from '@/lib/uuid'

export type ShareCamera = { lng: number; lat: number; zoom: number }

export type ShareState = {
  theme?: ShowcaseThemeKey
  clientId?: string | null
  camera?: ShareCamera | null
  statuses?: string[] // ShowcaseStatusKey[] — kept as strings to stay UI-agnostic
  healthLayer?: boolean
  tour?: boolean
  // Trouble layer (PR9)
  trouble?: boolean
  troubleMode?: 'window' | 'cumulative'
  troubleStep?: number
  troubleUnit?: 'week' | 'month'
  troubleCats?: string[]
  troubleWeighted?: boolean
  troubleResolved?: 'all' | 'unresolved'
  // Typhoon layer (PR9-typhoon)
  typhoon?: boolean
}

const STATUS_KEYS = new Set(['operational', 'single_post', 'terminated'])
const TROUBLE_CAT_KEYS = new Set(['critical', 'biometric', 'discipline', 'awol_unverified', 'awol', 'awol_notice_sent'])

// Validation lives on decode only — encode trusts its input (camera values
// come straight from MapLibre), so decode(encode(x)) drops out-of-range fields.
export function encodeShareState(s: ShareState): string {
  const q = new URLSearchParams()
  if (s.theme) q.set('t', s.theme)
  if (s.clientId) q.set('c', s.clientId)
  if (s.camera) q.set('cam', `${s.camera.lng.toFixed(5)},${s.camera.lat.toFixed(5)},${s.camera.zoom.toFixed(2)}`)
  if (s.statuses && s.statuses.length > 0) q.set('s', s.statuses.join('.'))
  if (s.healthLayer === false) q.set('h', '0')
  if (s.tour) q.set('tour', '1')
  if (s.trouble) q.set('tr', '1')
  if (s.typhoon) q.set('ty', '1')
  if (s.troubleMode === 'cumulative') q.set('trm', 'c')
  if (typeof s.troubleStep === 'number' && s.troubleStep >= 0) q.set('trs', String(s.troubleStep))
  if (s.troubleUnit === 'week') q.set('tru', 'w')
  if (s.troubleCats && s.troubleCats.length > 0) q.set('trc', s.troubleCats.join('.'))
  if (s.troubleWeighted) q.set('trw', '1')
  if (s.troubleResolved === 'unresolved') q.set('trr', 'u')
  return q.toString()
}

export function decodeShareState(hash: string): ShareState {
  const out: ShareState = {}
  const q = new URLSearchParams(hash.replace(/^#/, ''))

  const t = q.get('t')
  if (isShowcaseThemeKey(t)) out.theme = t

  const c = q.get('c')
  if (c && UUID_RE.test(c)) out.clientId = c

  const cam = q.get('cam')
  if (cam) {
    const [lng, lat, zoom] = cam.split(',').map(Number)
    if (
      [lng, lat, zoom].every(Number.isFinite) &&
      lng >= -180 && lng <= 180 && lat >= -90 && lat <= 90 && zoom >= 0 && zoom <= 24
    ) {
      out.camera = { lng, lat, zoom }
    }
  }

  const s = q.get('s')
  if (s !== null) {
    const parts = s.split('.').filter((k) => STATUS_KEYS.has(k))
    if (parts.length > 0) out.statuses = parts
  }

  if (q.get('h') === '0') out.healthLayer = false
  if (q.get('tour') === '1') out.tour = true
  if (q.get('tr') === '1') out.trouble = true
  if (q.get('ty') === '1') out.typhoon = true
  if (q.get('trm') === 'c') out.troubleMode = 'cumulative'
  const trs = q.get('trs')
  if (trs !== null && Number.isInteger(Number(trs)) && Number(trs) >= 0) out.troubleStep = Number(trs)
  if (q.get('tru') === 'w') out.troubleUnit = 'week'
  const trc = q.get('trc')
  if (trc !== null) {
    const parts = trc.split('.').filter((k) => TROUBLE_CAT_KEYS.has(k))
    if (parts.length > 0) out.troubleCats = parts
  }
  if (q.get('trw') === '1') out.troubleWeighted = true
  if (q.get('trr') === 'u') out.troubleResolved = 'unresolved'
  return out
}
