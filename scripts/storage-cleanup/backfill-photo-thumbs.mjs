// scripts/storage-cleanup/backfill-photo-thumbs.mjs
//
// OWNER-RUN backfill of photo thumbnails (PR #1533 part B). New photos get their `<key>.thumb.jpg` from the phone at upload; this makes
// the thumbnails of the photos that already exist. DRY RUN by default; nothing is written or deleted without --apply.
//
// NOTE: its removals (thumbnails only) call the Storage API directly and bypass the storage retirement claim every other clean-up goes through.
//
//   node --env-file=<worktree>/.env.local scripts/storage-cleanup/backfill-photo-thumbs.mjs            # dry run: plan + counts only
//   node --env-file=<worktree>/.env.local scripts/storage-cleanup/backfill-photo-thumbs.mjs --apply    # make the thumbnails
//   --limit N          at most N thumbnails this run (default: all)
//   --page-size N      rows per listing page, 1..1000 (default 1000)
//   --log <file>       JSONL log (default scripts/storage-cleanup/backfill-photo-thumbs.log.jsonl; appended; evidence, not state)
//
// Env: NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (as recompress.mjs). Needs migration 20261019122000 applied first
// (storage_objects_page / storage_objects_count).
//
// What it does
//   1. LISTS the whole photos bucket with the keyset-paged storage_objects_page (never the unpaged Storage list that recompress.mjs uses)
//      and RECONCILES: candidates + skipped must equal storage_objects_count, else it exits 3 and does nothing (an incomplete listing
//      would make every later claim wrong; just rerun, the bucket moved under the walk).
//   2. PREFLIGHT: every existing `.thumb.jpg` is checked against the trust rule (original exists AND (thumbnail owner null OR equals the
//      original's owner); never under guard-movements/). Untrusted ones are REPORTED; under --apply they are deleted and (when their
//      original is a candidate) regenerated. Prod had 0 thumbnails on 2026-10-19, so expect none.
//   3. EXCLUDES guard-movements/ (those leave the public bucket in part A), folder placeholders, existing thumbnails, non-images.
//   4. Downloads each original, makes a ~320 px JPEG with sharp (already a dependency; same encoder family as recompress.mjs), uploads it
//      as `<key>.thumb.jpg` with the SERVICE ROLE and upsert:false (an existing object is never overwritten).
//   5. RE-CHECKS the original after each upload (R12-B1): selfie retention may have claimed it since the download, and a thumbnail uploaded
//      after the claim would be left public for years. If the original is gone or has a storage_retirements row, the thumbnail just made is
//      removed again (settleAfterUpload). A thumbnail that still slips through is collected by selfie_retention_candidates.
//   RESUMABLE: the plan is recomputed from storage each run, so a rerun only does what is left. Exit codes: 0 ok, 1 failures, 2 usage/env,
//   3 listing did not reconcile.
import { createClient } from '@supabase/supabase-js'
import sharp from 'sharp'
import { appendFileSync } from 'node:fs'
import { BUCKET, existsResultToBool, planBackfill, reconcile, settleAfterUpload } from '../lib/photo-thumb-backfill.mjs'
import { THUMB_FALLBACK_QUALITY, THUMB_MAX_DIM, THUMB_QUALITY, THUMB_TARGET_BYTES } from '../../lib/storage/photo-thumb.ts'

const argv = process.argv.slice(2)
const APPLY = argv.includes('--apply')
const arg = (name, dflt) => { const i = argv.indexOf(name); return i > -1 ? argv[i + 1] : dflt }
const LIMIT = arg('--limit') ? Number.parseInt(arg('--limit'), 10) : Infinity
const PAGE = Math.min(1000, Math.max(1, Number.parseInt(arg('--page-size', '1000'), 10) || 1000))
const LOG = arg('--log', 'scripts/storage-cleanup/backfill-photo-thumbs.log.jsonl')
if (!(LIMIT > 0)) { console.error('--limit must be a positive number'); process.exit(2) }

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!URL || !KEY) { console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY'); process.exit(2) }
const supabase = createClient(URL, KEY, { auth: { persistSession: false } })

const log = (event) => appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), apply: APPLY, ...event }) + '\n')

async function listAll() {
  const rows = []
  let after = null
  for (;;) {
    const { data, error } = await supabase.rpc('storage_objects_page', { p_bucket: BUCKET, p_after: after, p_limit: PAGE, p_prefix: null })
    if (error) throw new Error(`storage_objects_page: ${error.message}`)
    if (!data.length) break
    for (const r of data) rows.push({ name: r.name, size: r.size, created_at: r.created_at, owner_id: r.owner_id, mimetype: r.mimetype })
    after = data[data.length - 1].name
    if (data.length < PAGE) break
  }
  return rows
}

async function makeThumb(input) {
  const encode = (q) => sharp(input).rotate()
    .resize({ width: THUMB_MAX_DIM, height: THUMB_MAX_DIM, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: Math.round(q * 100), mozjpeg: true }).toBuffer()
  let out = await encode(THUMB_QUALITY)
  if (out.length > THUMB_TARGET_BYTES) { const smaller = await encode(THUMB_FALLBACK_QUALITY); if (smaller.length < out.length) out = smaller }
  return out
}

async function main() {
  console.log(`Mode: ${APPLY ? 'APPLY' : 'DRY RUN'} | page ${PAGE} | limit ${LIMIT === Infinity ? 'none' : LIMIT} | log ${LOG}`)
  const rows = await listAll()
  const { data: count, error: cErr } = await supabase.rpc('storage_objects_count', { p_bucket: BUCKET, p_prefix: null })
  if (cErr) throw new Error(`storage_objects_count: ${cErr.message}`)
  const plan = planBackfill(rows)
  const rec = reconcile(plan, count)
  log({ event: 'plan', rows: plan.rows, listed: plan.listed, skipped: plan.skipped, todo: plan.todo.length, untrusted: plan.untrusted.length, count: rec.count, reconciled: rec.ok })
  console.log(`Listed ${rows.length} objects (count says ${rec.count}): ${plan.listed} candidates + ${plan.skippedTotal} skipped ${JSON.stringify(plan.skipped)}`)
  if (!rec.ok) {
    console.error(`LISTING DOES NOT RECONCILE: candidates ${plan.listed} + skipped ${plan.skippedTotal} = ${rec.sum}, rows ${plan.rows}, storage_objects_count ${rec.count}. Nothing was changed; rerun.`)
    process.exit(3)
  }
  console.log(`Already have a trusted thumbnail: ${plan.alreadyDone} | to make: ${plan.todo.length} | untrusted thumbnails: ${plan.untrusted.length}`)
  for (const u of plan.untrusted) { console.log(`  UNTRUSTED ${u.reason}: ${u.name}`); log({ event: 'untrusted', name: u.name, reason: u.reason }) }
  if (!APPLY) {
    for (const t of plan.todo.slice(0, 10)) console.log(`  would make ${t.thumb}${t.replace ? ' (replacing an untrusted one)' : ''}`)
    console.log('Dry run: nothing written. Rerun with --apply.')
    return 0
  }

  let failed = 0
  const failedDelete = new Set()
  for (const u of plan.untrusted) {
    const { error } = await supabase.storage.from(BUCKET).remove([u.name])
    log({ event: 'delete-untrusted', name: u.name, reason: u.reason, ok: !error })
    if (error) { failed++; failedDelete.add(u.name); console.error(`  FAIL delete ${u.name}`) }
  }
  const io = {
    originalExists: async (name) => existsResultToBool(await supabase.storage.from(BUCKET).exists(name)),
    ledgerRow: async (name) => {
      const r = await supabase.from('storage_retirements').select('state').eq('bucket_id', BUCKET).eq('name', name).maybeSingle()
      if (r.error) throw new Error(`storage_retirements: ${r.error.message}`)
      return r.data
    },
    removeThumb: async (thumb) => {
      const r = await supabase.storage.from(BUCKET).remove([thumb])
      if (r.error) throw new Error(`remove ${thumb}: ${r.error.message}`)
    },
  }
  let made = 0, existed = 0, dropped = 0, i = 0
  for (const t of plan.todo.slice(0, Number.isFinite(LIMIT) ? LIMIT : undefined)) {
    i++
    try {
      if (failedDelete.has(t.thumb)) continue
      const dl = await supabase.storage.from(BUCKET).download(t.name)
      if (dl.error) throw new Error(`download: ${dl.error.message}`)
      const buf = await makeThumb(Buffer.from(await dl.data.arrayBuffer()))
      const up = await supabase.storage.from(BUCKET).upload(t.thumb, buf, { contentType: 'image/jpeg', upsert: false, cacheControl: '86400' })
      if (up.error) {
        if (/already exists|duplicate|409/i.test(`${up.error.message} ${up.error.statusCode ?? ''}`)) { existed++; log({ event: 'exists', name: t.name }); continue }
        throw new Error(`upload: ${up.error.message}`)
      }
      const verdict = await settleAfterUpload(t, io)
      if (!verdict.kept) { dropped++; log({ event: 'dropped', name: t.name, reason: verdict.reason }); continue }
      made++
      log({ event: 'made', name: t.name, bytes: buf.length })
      if (i % 100 === 0) console.log(`  ...${i}/${plan.todo.length} made:${made} exists:${existed} failed:${failed}`)
    } catch (e) {
      failed++
      log({ event: 'fail', name: t.name, error: String(e?.message ?? e).slice(0, 200) })
      console.error(`  FAIL ${t.name}: ${e?.message ?? e}`)
    }
  }
  console.log(`Done. made=${made} exists=${existed} dropped=${dropped} (original claimed / gone after the upload) failed=${failed}`)
  return failed ? 1 : 0
}

main().then((c) => process.exit(c), (e) => { console.error(e); log({ event: 'abort', error: String(e?.message ?? e).slice(0, 200) }); process.exit(1) })
