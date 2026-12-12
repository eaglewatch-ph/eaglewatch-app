// scripts/storage-cleanup/move-movement-attachments.mjs
//
// OWNER-RUN move of legacy movement attachments from the PUBLIC photos bucket into the PRIVATE movement-documents bucket (PR #1533 part A,
// plan docs/superpowers/plans/2026-10-19-storage-retirement-a-b-c.md). DRY RUN by default; nothing is written without --apply.
//
//   node --env-file=<worktree>/.env.local scripts/storage-cleanup/move-movement-attachments.mjs            # dry run: plan + residual only
//   node --env-file=<worktree>/.env.local scripts/storage-cleanup/move-movement-attachments.mjs --apply    # copy, verify, rewrite
//   --page-size N      rows per page, 1..1000 (default 1000)
//   --log <file>       JSONL log (default scripts/storage-cleanup/move-movement-attachments.log.jsonl; appended; evidence, not state)
//
// Env: NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY. Needs migrations 20261019121900, 20261019122000 and 20261019122100 applied first
// (storage_objects_page / storage_objects_count, movement_attachment_cas, and the movement-documents bucket).
//
// What it does (the planning rules live in scripts/lib/movement-attachment-move.mjs, unit-tested)
//   1. LISTS photos under guard-movements/ and discipline/ias_guard_explanation/ and the whole movement-documents bucket with the keyset-paged
//      storage_objects_page and RECONCILES each against storage_objects_count; a listing that does not reconcile exits 3 and changes nothing.
//   2. READS every reference of the 22 allowlisted columns (ATTACHMENT_COLUMNS: guard_movement_reports incl. the photo_urls array,
//      leave_3rd_day_status.attachment_url, ias_records.guard_explanation_url) with the service role, keyset-paged on id.
//   3. PLANS each legacy URL: the source object comes from the PARSED path (raw reading, then percent-decoded). The stored URL is never fetched
//      and its host is never trusted. Raw and decoded both existing as different objects: skipped and reported.
//   4. COPIES (--apply) with the Storage copy API (JSON body, so a literal %41 in a name is not misread as an escape by a URL) with no upsert:
//      an existing destination is never overwritten; the destination name is the source name byte-for-byte. An existing destination is accepted
//      only when its size AND sha256 equal the source's; a fresh copy is re-downloaded and verified the same way. Bytes are read from the
//      project's own origin (NEXT_PUBLIC_SUPABASE_URL) with percent-encoded segments, never from a stored URL.
//   5. REWRITES the row with movement_attachment_cas(table, id, column, old, new) (compare-and-set; allowlist inside the function). A false
//      result (the row changed) or EW410 (the source was claimed for removal) leaves the row legacy: run the pass again.
//   6. NEVER DELETES anything. Moved sources become ordinary orphans and leave through the orphan cron's claim protocol (8-day grace).
//   7. RESIDUAL REPORT from a fresh read after the pass: photos objects still under the two prefixes - unreferenced (the cron removes them),
//      referenced by table.column.id (a BLOCKER: rerun), and legacy values that match no object.
//
// Order of use (plan): pass 1 -> owner sets app_settings 'movement.legacy_public_refs' = 'false' -> pass 2 (catches what was referenced
// meanwhile) -> one cron night -> acceptance: storage_objects_page('photos', ..., 'guard-movements/') returns nothing.
// Restartable and idempotent: the plan is recomputed from the database and storage each run; rewritten rows are already private.
// Exit codes: 0 ok (a residual is reported, not an error), 1 failures, 2 usage/env, 3 listing did not reconcile.
import { createClient } from '@supabase/supabase-js'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import {
  DEST_BUCKET, SOURCE_BUCKET, SOURCE_PREFIXES, attachmentColumns, buildPlan, classifyCas, decideDestination, enumerateRefs, reconcileListing,
  refKey, residualReport,
} from '../lib/movement-attachment-move.mjs'

const argv = process.argv.slice(2)
const APPLY = argv.includes('--apply')
const arg = (name, dflt) => { const i = argv.indexOf(name); return i > -1 ? argv[i + 1] : dflt }
const PAGE = Math.min(1000, Math.max(1, Number.parseInt(arg('--page-size', '1000'), 10) || 1000))
const LOG = arg('--log', 'scripts/storage-cleanup/move-movement-attachments.log.jsonl')

const ORIGIN = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').replace(/\/+$/, '')
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!ORIGIN || !KEY) { console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY'); process.exit(2) }
const supabase = createClient(ORIGIN, KEY, { auth: { persistSession: false } })

const log = (event) => appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), apply: APPLY, ...event }) + '\n')
const short = (e) => String(e?.message ?? e).slice(0, 200)

/** Keyset-paged listing of one bucket (optionally one prefix) as Map<name, { size }>, reconciled against storage_objects_count. */
async function listBucket(bucket, prefix) {
  const rows = []
  let after = null
  for (;;) {
    const { data, error } = await supabase.rpc('storage_objects_page', { p_bucket: bucket, p_after: after, p_limit: PAGE, p_prefix: prefix })
    if (error) throw new Error(`storage_objects_page: ${error.message}`)
    if (!data.length) break
    for (const r of data) rows.push({ name: r.name, size: r.size == null ? null : Number(r.size) })
    after = data[data.length - 1].name
    if (data.length < PAGE) break
  }
  const { data: count, error } = await supabase.rpc('storage_objects_count', { p_bucket: bucket, p_prefix: prefix })
  if (error) throw new Error(`storage_objects_count: ${error.message}`)
  return { rows, rec: reconcileListing(rows.length, count) }
}

const toMap = (rows) => new Map(rows.filter((r) => r.size != null && !r.name.endsWith('/.emptyFolderPlaceholder')).map((r) => [r.name, { size: r.size }]))

/** Every stored reference of the 22 columns, keyset-paged on id (unique ordering). */
async function readRefs() {
  const refs = []
  const tables = [...new Set(attachmentColumns().map((c) => c.table))]
  for (const table of tables) {
    const cols = attachmentColumns().filter((c) => c.table === table).map((c) => c.column)
    let last = null
    for (;;) {
      let q = supabase.from(table).select(['id', ...cols].join(',')).order('id', { ascending: true }).limit(PAGE)
      if (last) q = q.gt('id', last)
      const { data, error } = await q
      if (error) throw new Error(`read ${table}: ${error.message}`)
      if (!data.length) break
      refs.push(...enumerateRefs(table, data))
      last = data[data.length - 1].id
      if (data.length < PAGE) break
    }
  }
  return refs
}

/** Bytes of an object read from the project's OWN origin with the service role; each path segment percent-encoded (a literal % stays literal). */
async function fetchObject(bucket, name) {
  const path = name.split('/').map(encodeURIComponent).join('/')
  const res = await fetch(`${ORIGIN}/storage/v1/object/${bucket}/${path}`, { headers: { Authorization: `Bearer ${KEY}`, apikey: KEY } })
  if (!res.ok) throw new Error(`download ${bucket}/${name}: HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  return { size: buf.length, sha: createHash('sha256').update(buf).digest('hex') }
}

const isDuplicate = (e) => /already exists|duplicate|409/i.test(`${e?.message ?? ''} ${e?.statusCode ?? ''} ${e?.status ?? ''} ${e?.error ?? ''}`)

async function loadWorld() {
  const src = new Map()
  for (const prefix of SOURCE_PREFIXES) {
    const l = await listBucket(SOURCE_BUCKET, prefix)
    if (!l.rec.ok) return { error: `photos/${prefix}: listed ${l.rec.rows}, storage_objects_count ${l.rec.count}` }
    for (const [k, v] of toMap(l.rows)) src.set(k, v)
  }
  const d = await listBucket(DEST_BUCKET, null)
  if (!d.rec.ok) return { error: `${DEST_BUCKET}: listed ${d.rec.rows}, storage_objects_count ${d.rec.count}` }
  return { ctx: { source: src, dest: toMap(d.rows) }, srcRows: [...src].map(([name, v]) => ({ name, size: v.size })) }
}

function printResidual(title, res) {
  console.log(`${title}: ${res.referenced.length} still referenced (${res.referenced.filter((r) => !r.pending).length} blocker${res.referenced.filter((r) => !r.pending).length === 1 ? '' : 's'}), ` +
    `${res.unreferenced.length} unreferenced (the orphan cron removes them), ${res.unmatched.length} unmatched value(s)`)
  for (const r of res.referenced) console.log(`  ${r.pending ? 'pending move' : 'BLOCKER'} ${r.name} <- ${r.refs.join(', ')}`)
  for (const u of res.unmatched) console.log(`  UNMATCHED ${u.reason}: ${u.ref.table}.${u.ref.column}.${u.ref.id}`)
}

async function main() {
  console.log(`Mode: ${APPLY ? 'APPLY' : 'DRY RUN'} | page ${PAGE} | log ${LOG}`)
  const world = await loadWorld()
  if (world.error) {
    console.error(`LISTING DOES NOT RECONCILE (${world.error}). Nothing was changed; rerun.`)
    log({ event: 'abort', reason: 'listing', detail: world.error })
    return 3
  }
  const refs = await readRefs()
  const plan = buildPlan(refs, world.ctx)
  log({ event: 'plan', refs: refs.length, counts: plan.counts, copies: plan.copies.length, reports: plan.reports.length })
  console.log(`References read: ${refs.length} | ${JSON.stringify(plan.counts)} | distinct objects to copy: ${plan.copies.length}`)
  for (const r of plan.reports) {
    console.log(`  ${r.action.toUpperCase()} ${r.ref.table}.${r.ref.column}.${r.ref.id}`)
    log({ event: 'report', action: r.action, table: r.ref.table, column: r.ref.column, id: r.ref.id })
  }
  const pending = new Set(plan.copies.flatMap((c) => c.refs.map(refKey)))

  if (!APPLY) {
    for (const c of plan.copies.slice(0, 20)) console.log(`  would ${c.destExists ? 'verify the existing destination of' : 'copy'} ${c.source} -> ${DEST_BUCKET}/${c.dest} (${c.refs.length} reference(s))`)
    printResidual('Residual (current state)', residualReport(world.srcRows, refs, pending))
    console.log('Dry run: nothing written. Rerun with --apply.')
    return 0
  }

  let failed = 0
  const tally = { rewritten: 0, 'replan-changed': 0, 'replan-retired': 0, error: 0, conflict: 0, 'verify-failed': 0, copied: 0, adopted: 0 }
  let n = 0
  for (const c of plan.copies) {
    n++
    try {
      let fresh = false
      if (!c.destExists) {
        const { error } = await supabase.storage.from(SOURCE_BUCKET).copy(c.source, c.dest, { destinationBucket: DEST_BUCKET })
        if (error && !isDuplicate(error)) throw new Error(`copy: ${error.message}`)
        fresh = !error   // a duplicate means somebody (a restart, another run) made it first: judge it like a pre-existing destination
      }
      const [s, d] = [await fetchObject(SOURCE_BUCKET, c.source), await fetchObject(DEST_BUCKET, c.dest)]
      const verdict = decideDestination({ srcSize: s.size, srcSha: s.sha, dstSize: d.size, dstSha: d.sha, fresh })
      log({ event: 'copy', source: c.source, fresh, verdict, bytes: s.size })
      if (verdict !== 'verified') {
        tally[verdict]++
        if (verdict === 'verify-failed') failed++
        console.error(`  ${verdict.toUpperCase()} ${c.source}: the destination is not a byte-identical copy; its ${c.refs.length} reference(s) stay legacy`)
        continue
      }
      tally[fresh ? 'copied' : 'adopted']++
      for (const ref of c.refs) {
        const r = await supabase.rpc('movement_attachment_cas', { p_table: ref.table, p_id: ref.id, p_col: ref.column, p_old: ref.value, p_new: c.newValue })
        const outcome = classifyCas(r)
        tally[outcome]++
        log({ event: 'cas', outcome, table: ref.table, column: ref.column, id: ref.id, source: c.source })
        if (outcome === 'error') { failed++; console.error(`  FAIL cas ${ref.table}.${ref.column}.${ref.id}: ${short(r.error)}`) }
        else if (outcome !== 'rewritten') console.log(`  ${outcome} ${ref.table}.${ref.column}.${ref.id}: stays legacy, run the pass again`)
      }
      if (n % 25 === 0) console.log(`  ...${n}/${plan.copies.length} ${JSON.stringify(tally)}`)
    } catch (e) {
      failed++
      log({ event: 'fail', source: c.source, error: short(e) })
      console.error(`  FAIL ${c.source}: ${short(e)}`)
    }
  }
  console.log(`Done. ${JSON.stringify(tally)} failed=${failed}`)

  // Final word: re-read, so a conflict or a reference written meanwhile shows up as a blocker.
  const after = await loadWorld()
  if (after.error) { console.error(`Residual not computed (${after.error}); rerun the dry run.`); return failed ? 1 : 3 }
  const refsAfter = await readRefs()
  const res = residualReport(after.srcRows, refsAfter)
  log({ event: 'residual', referenced: res.referenced.length, unreferenced: res.unreferenced.length, unmatched: res.unmatched.length })
  printResidual('Residual (after the pass)', res)
  return failed ? 1 : 0
}

main().then((c) => process.exit(c), (e) => { console.error(e); log({ event: 'abort', error: short(e) }); process.exit(1) })
