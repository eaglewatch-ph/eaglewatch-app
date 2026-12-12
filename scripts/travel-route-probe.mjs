// scripts/travel-route-probe.mjs
//
// ONE live computeRoutes call against a known pair (EW office area → Makati
// CBD) to verify the key works, the basic-tier field mask is accepted, and the
// response parses. Run once before the backfill. Usage:
//   node scripts/travel-route-probe.mjs
import { readFileSync } from 'node:fs'

const env = Object.fromEntries(
  readFileSync('.env.local', 'utf8').split('\n')
    .filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
)
const key = env.GOOGLE_ROUTES_API_KEY || env.GOOGLE_GEOCODING_API_KEY
if (!key) { console.error('No Google key in .env.local'); process.exit(1) }

const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Goog-Api-Key': key,
    'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration',
  },
  body: JSON.stringify({
    origin: { location: { latLng: { latitude: 14.5995, longitude: 120.9842 } } },      // Manila City Hall
    destination: { location: { latLng: { latitude: 14.5547, longitude: 121.0244 } } }, // Makati CBD
    travelMode: 'DRIVE',
  }),
})
console.log('HTTP', res.status, res.statusText)
const data = await res.json()
console.log(JSON.stringify(data, null, 2))
const r = data.routes?.[0]
if (r?.distanceMeters && r?.duration) {
  console.log(`\nPROBE OK — ${(r.distanceMeters / 1000).toFixed(1)} km, ${Math.round(parseInt(r.duration) / 60)} min free-flow`)
} else {
  console.error('\nPROBE FAILED — unexpected shape'); process.exit(1)
}
