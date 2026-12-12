// scripts/travel-route-backfill.mjs
//
// ONE-TIME supervised backfill of travel_route_cache for every assigned
// active guard whose home geocode is rooftop/range (~1,031 pairs, ~10% of one
// month's free computeRoutes bucket). Resumable: existing pair_keys are
// skipped, so re-running only pays for what's missing. Sequential — the API
// is rate-limited per second and errors should surface cleanly.
//
// pair_key comes from the app's own routePairKey (lib/geo/route-pair.ts) and the
// terminal-status filter from lib/employee-statuses.ts, both imported through
// scripts/alias-hook.mjs — no hand-copied format to keep in lockstep.
// Usage:  node scripts/travel-route-backfill.mjs [--dry-run] [--cap N]
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import { createClient } from '@supabase/supabase-js'

register('./alias-hook.mjs', import.meta.url)
const { routePairKey } = await import('@/lib/geo/route-pair')
const { PERMANENT_OUT_STATUS_IN_LIST } = await import('@/lib/employee-statuses')

const env = Object.fromEntries(
  readFileSync('.env.local', 'utf8').split('\n')
    .filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
)
const key = env.GOOGLE_ROUTES_API_KEY || env.GOOGLE_GEOCODING_API_KEY
const sb = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY)
const dryRun = process.argv.includes('--dry-run')
const capArg = process.argv.indexOf('--cap')
const cap = capArg > -1 ? parseInt(process.argv[capArg + 1], 10) : Infinity

// Page through employees (the 1000-row PostgREST cap applies to scripts too).
const employees = []
for (let from = 0; ; from += 1000) {
  const { data, error } = await sb.from('employees')
    .select('id, latitude, longitude, geocode_precision, detachments!detachment_id(latitude, longitude)')
    .not('detachment_id', 'is', null)
    .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
    .in('geocode_precision', ['rooftop', 'range'])
    .not('latitude', 'is', null)
    .order('id', { ascending: true })
    .range(from, from + 999)
  if (error) { console.error(error); process.exit(1) }
  employees.push(...data)
  if (data.length < 1000) break
}

const wanted = new Map() // pair_key -> {olat,olng,dlat,dlng}
for (const e of employees) {
  const d = e.detachments
  if (!d || d.latitude == null || d.longitude == null) continue
  const k = routePairKey(e.latitude, e.longitude, d.latitude, d.longitude)
  if (!k) continue
  if (!wanted.has(k)) wanted.set(k, { olat: e.latitude, olng: e.longitude, dlat: d.latitude, dlng: d.longitude })
}

const existing = new Set()
for (let from = 0; ; from += 1000) {
  const { data, error } = await sb.from('travel_route_cache')
    .select('pair_key').order('pair_key').range(from, from + 999)
  if (error) { console.error(error); process.exit(1) }
  data.forEach((r) => existing.add(r.pair_key))
  if (data.length < 1000) break
}

const missing = [...wanted.entries()].filter(([k]) => !existing.has(k)).slice(0, cap)
console.log(`guards=${employees.length} distinct pairs=${wanted.size} cached=${existing.size} to-fetch=${missing.length}${dryRun ? ' (dry run)' : ''}`)
if (dryRun || missing.length === 0) process.exit(0)

let ok = 0, noRoute = 0, errors = 0
for (const [k, p] of missing) {
  const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration' },
    body: JSON.stringify({
      origin: { location: { latLng: { latitude: p.olat, longitude: p.olng } } },
      destination: { location: { latLng: { latitude: p.dlat, longitude: p.dlng } } },
      travelMode: 'DRIVE',
    }),
  }).catch((e) => ({ ok: false, status: 0, statusText: String(e) }))

  if (!res.ok) { errors++; console.error(`ERR ${k}: HTTP ${res.status} ${res.statusText}`); if (errors >= 10) { console.error('10 consecutive-ish errors — aborting (quota/key issue?)'); break } continue }
  const data = await res.json()
  const r = data.routes?.[0]
  const row = { pair_key: k, origin_lat: p.olat, origin_lng: p.olng, dest_lat: p.dlat, dest_lng: p.dlng }
  if (r?.distanceMeters && r?.duration) {
    ok++
    Object.assign(row, { road_km: Math.round(r.distanceMeters / 100) / 10, freeflow_minutes: Math.max(1, Math.round(parseInt(r.duration) / 60)), status: 'ok' })
  } else { noRoute++; Object.assign(row, { status: 'no_route' }) }
  const { error } = await sb.from('travel_route_cache').upsert(row, { onConflict: 'pair_key' })
  if (error) { errors++; console.error(`WRITE ERR ${k}:`, error.message) }
  if ((ok + noRoute) % 100 === 0) console.log(`  ${ok + noRoute}/${missing.length}…`)
}
console.log(`DONE ok=${ok} no_route=${noRoute} errors=${errors}`)
