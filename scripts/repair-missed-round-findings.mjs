#!/usr/bin/env node
// scripts/repair-missed-round-findings.mjs
//
// PR10. Retires the missed_round findings that the ungated sweep should never
// have created: those whose supervisory post had NO submitted DAR for the
// shift/day, so nobody was on duty to miss a round.
//
// RUN THIS AFTER THE GATE IS DEPLOYED. Repairing first just lets the hourly
// cron refill the backlog within the hour.
//
// Dry run (default):  node scripts/repair-missed-round-findings.mjs
// Apply:              node scripts/repair-missed-round-findings.mjs --apply
//
// Expected dry-run count as of 2026-09-03: 1277 (every open missed_round
// finding on ANE, which has never had a submitted DAR). A materially smaller
// number means the DAR join is not matching — STOP and investigate, because
// the sweep gate is probably wrong in the same way.
//
// The attribution predicate and the batch size are the app's own
// (lib/post-inspections/dar-attribution.ts, lib/supabase/chunked-in.ts),
// imported through scripts/alias-hook.mjs — the hand-copied predicate this
// used to carry had already drifted (a falsy check where the app requires a
// non-empty STRING for each key).

import { register } from 'node:module'
import { createClient } from '@supabase/supabase-js'

register('./alias-hook.mjs', import.meta.url)
const { SUBMITTED_DAR_STATES, darAttributionKeys } = await import('@/lib/post-inspections/dar-attribution')
const { IN_CHUNK_SIZE } = await import('@/lib/supabase/chunked-in')

const APPLY = process.argv.includes('--apply')
const URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY

if (!URL || !KEY) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY')
  process.exit(1)
}

// Findings are system rows: supervisors cannot write them, so this needs the
// service role. RLS-blocked writes return no error here — the row count is the
// only truthful signal, which is why every batch below is count-checked.
const sb = createClient(URL, KEY, { auth: { persistSession: false } })

const RESOLUTION_NOTE =
  'Auto-resolved by PR10: no submitted DAR for this shift, so no supervisor was on duty to miss a round. ' +
  'The sweep that created this finding did not check DAR; it now does.'

async function fetchAll(build) {
  const out = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().order('id', { ascending: true }).range(from, from + 999)
    if (error) throw new Error(`query failed: ${error.message}`)
    out.push(...(data ?? []))
    if ((data ?? []).length < 1000) return out
  }
}

async function main() {
  const findings = await fetchAll(() => sb
    .from('inspection_findings')
    .select('id, detachment_id, details')
    .eq('kind', 'missed_round')
    .eq('status', 'open'))

  console.log(`Open missed_round findings: ${findings.length}`)

  // Exclude anything already escalated to a discipline case — someone is
  // actively working it and it must not be silently auto-resolved.
  const escalated = await fetchAll(() => sb
    .from('ias_records')
    .select('id, source_id')
    .eq('source_type', 'post_inspection_finding'))
  const escalatedIds = new Set(escalated.map((r) => r.source_id))

  const dars = await fetchAll(() => sb
    .from('dar_entries')
    .select('id, post_id, work_date, shift')
    .in('draft_or_submitted', SUBMITTED_DAR_STATES))
  const darKeys = new Set(dars.map((d) => `${d.post_id}|${d.work_date}|${d.shift}`))

  const target = []
  let keptGenuine = 0, keptEscalated = 0, keptMalformed = 0
  for (const f of findings) {
    if (escalatedIds.has(f.id)) { keptEscalated++; continue }
    const k = darAttributionKeys(f.details)
    if (!k) { keptMalformed++; continue }
    if (darKeys.has(`${k.postId}|${k.workDate}|${k.shift}`)) { keptGenuine++; continue }
    target.push(f)
  }

  const byDate = {}
  for (const f of target) {
    const k = `${f.details.eff_date} ${f.details.shift}`
    byDate[k] = (byDate[k] ?? 0) + 1
  }

  console.log(`\nWould resolve:            ${target.length}`)
  console.log(`Kept — genuine (had DAR): ${keptGenuine}`)
  console.log(`Kept — escalated to IAS:  ${keptEscalated}`)
  console.log(`Kept — malformed details: ${keptMalformed}`)
  console.log('\nBreakdown by eff_date + shift:')
  for (const k of Object.keys(byDate).sort()) console.log(`  ${k}  ${byDate[k]}`)

  if (!APPLY) {
    console.log('\nDRY RUN — nothing written. Re-run with --apply to resolve them.')
    return
  }

  // IN_CHUNK_SIZE (50), not 200. 200 ids
  // is ~7.4KB of `id=in.(…)` query string — under the ~8KB proxy limit, but not
  // by enough. A truncated URL is answered on the PARTIAL id list with no error,
  // so the batch would quietly resolve fewer rows than it reported targeting.
  let done = 0
  let short = 0
  for (let i = 0; i < target.length; i += IN_CHUNK_SIZE) {
    const batch = target.slice(i, i + IN_CHUNK_SIZE)
    const ids = batch.map((f) => f.id)
    const { data, error } = await sb
      .from('inspection_findings')
      .update({
        status: 'resolved',
        resolved_at: new Date().toISOString(),
        resolution_note: RESOLUTION_NOTE,
      })
      .in('id', ids)
      .eq('status', 'open')
      .select('id')
    if (error) throw new Error(`batch update failed: ${error.message}`)
    // A zero row count is a FAILURE, not a quiet success — an RLS-blocked write
    // returns no error in this client.
    const n = (data ?? []).length
    if (n === 0) throw new Error(`batch at offset ${i} wrote 0 rows — aborting`)
    // A SHORT batch is not necessarily wrong — `.eq('status','open')` skips a
    // row someone resolved concurrently — but it is the same symptom as URL
    // truncation, so say so rather than letting the totals quietly disagree.
    if (n < batch.length) {
      short += batch.length - n
      console.warn(`  WARNING: batch at offset ${i} wrote ${n} of ${batch.length}`)
    }
    done += n
    console.log(`  resolved ${done}/${target.length}`)
  }

  console.log(`\nDone. Resolved ${done} findings.`)
  if (done !== target.length) {
    console.warn(`\nWARNING: ${target.length - done} targeted finding(s) were NOT resolved ` +
      `(${short} from short batches). Re-run the dry run and reconcile before assuming success.`)
  }
}

main().catch((err) => { console.error(err.message); process.exit(1) })
