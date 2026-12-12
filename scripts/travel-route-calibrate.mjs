// scripts/travel-route-calibrate.mjs
//
// Derives TRAVEL_CONGESTION_FACTOR: median of (parsed claimed minutes ÷
// Google free-flow minutes) across routed precise-home pairs with a readable
// claim. Read-only; prints the number to hard-code into travel-bands.ts.
// NOTE: uses a SQL-side minutes parse of the most common claim forms only —
// the calibration needs a robust median, not full parser coverage.
//
// NOT YET RUNNABLE: depends on the `travel_calibration_ratios()` SQL function
// (created at calibration time, not part of this PR) and on travel_route_cache
// being populated by the Google Routes backfill, which is blocked on an API
// key the owner is still fetching. Do not run until both exist.
import { readFileSync } from 'node:fs'
import { createClient } from '@supabase/supabase-js'

const env = Object.fromEntries(
  readFileSync('.env.local', 'utf8').split('\n')
    .filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
)
const sb = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY)
const { data, error } = await sb.rpc('travel_calibration_ratios')
if (error) { console.error(error); process.exit(1) }
const ratios = data.map((r) => r.ratio).sort((a, b) => a - b)
const mid = Math.floor(ratios.length / 2)
const median = ratios.length % 2 ? ratios[mid] : (ratios[mid - 1] + ratios[mid]) / 2
console.log(`pairs=${ratios.length} p25=${ratios[Math.floor(ratios.length * .25)].toFixed(2)} median=${median.toFixed(2)} p75=${ratios[Math.floor(ratios.length * .75)].toFixed(2)}`)
console.log(`\nTRAVEL_CONGESTION_FACTOR = ${(Math.round(median * 20) / 20).toFixed(2)}  // rounded to 0.05`)
