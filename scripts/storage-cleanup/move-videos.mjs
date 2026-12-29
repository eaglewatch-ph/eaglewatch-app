// scripts/storage-cleanup/move-videos.mjs
//
// DO NOT RE-RUN: the move is done, and this script does not know the `/media/<bucket>/<key>` app link form of a stored reference.
//
// One-time migration: move every file referenced by
// sa_critical_incidents.video_urls from the `photos` bucket to the new
// `videos` bucket, and rewrite the DB references.
//
// Strategy: for each row, copy each path photos -> videos, verify the copy,
// build a new video_urls array with rewritten URLs, UPDATE the row, then
// delete from photos. Each row is processed atomically (copy-all-then-update),
// so a mid-row failure leaves the row unchanged and the videos-bucket copies
// can be re-run idempotently (storage upload uses upsert).
//
// Run from worktree root:
//   node --env-file=/Users/jamila/Desktop/Claude/Projects/eaglewatch/.worktrees/foundation/.env.local \
//        scripts/storage-cleanup/move-videos.mjs --dry-run
//   node --env-file=/Users/jamila/Desktop/Claude/Projects/eaglewatch/.worktrees/foundation/.env.local \
//        scripts/storage-cleanup/move-videos.mjs

import { createClient } from '@supabase/supabase-js'

const SRC_BUCKET = 'photos'
const DST_BUCKET = 'videos'
const DRY_RUN = process.argv.includes('--dry-run')

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!URL || !KEY) throw new Error('Missing env vars')

const supabase = createClient(URL, KEY, { auth: { persistSession: false } })
const PUBLIC_PHOTOS_PREFIX  = `${URL}/storage/v1/object/public/${SRC_BUCKET}/`
const PUBLIC_VIDEOS_PREFIX  = `${URL}/storage/v1/object/public/${DST_BUCKET}/`

function bareFromVideoUrl(v) {
  // Strip the photos-bucket URL prefix; pass bare paths through.
  return v.replace(/^https?:\/\/[^/]+\/storage\/v1\/object\/(public\/)?photos\//, '')
}

async function copyOne(barePath) {
  // download from photos
  const dl = await supabase.storage.from(SRC_BUCKET).download(barePath)
  if (dl.error) throw new Error(`download ${barePath}: ${dl.error.message}`)
  const buf = Buffer.from(await dl.data.arrayBuffer())

  // upload to videos at same path
  const up = await supabase.storage.from(DST_BUCKET).upload(barePath, buf, {
    contentType: dl.data.type || 'application/octet-stream',
    upsert: true,
  })
  if (up.error) throw new Error(`upload ${barePath}: ${up.error.message}`)
  return { bytes: buf.length, mime: dl.data.type }
}

async function main() {
  console.log(`Mode: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}`)
  // Pull every incident with video_urls
  const { data: rows, error } = await supabase
    .from('sa_critical_incidents')
    .select('id, incident_ref, video_urls')
    .not('video_urls', 'is', null)
  if (error) throw error
  const targets = (rows ?? []).filter(r => Array.isArray(r.video_urls) && r.video_urls.length > 0)
  console.log(`Incidents with video_urls: ${targets.length}`)

  let copied = 0, failedRows = 0, totalBytes = 0
  for (const r of targets) {
    const bares = r.video_urls.map(bareFromVideoUrl)
    const newUrls = []
    try {
      for (const b of bares) {
        if (!DRY_RUN) {
          const res = await copyOne(b)
          totalBytes += res.bytes
        }
        newUrls.push(`${PUBLIC_VIDEOS_PREFIX}${b}`)
        copied++
      }
      // All copies done — update DB to point at the new bucket.
      if (!DRY_RUN) {
        const { error: updErr } = await supabase
          .from('sa_critical_incidents')
          .update({ video_urls: newUrls })
          .eq('id', r.id)
        if (updErr) throw new Error(`update ${r.incident_ref}: ${updErr.message}`)
        // Now safe to delete from photos
        const { error: delErr } = await supabase.storage.from(SRC_BUCKET).remove(bares)
        if (delErr) throw new Error(`delete ${r.incident_ref}: ${delErr.message}`)
      }
      console.log(`  ${r.incident_ref}: ${bares.length} files ${DRY_RUN ? 'would migrate' : 'migrated'}`)
    } catch (e) {
      failedRows++
      console.error(`  FAIL ${r.incident_ref}: ${e.message || e}`)
    }
  }

  console.log(`\nDone. incidents=${targets.length}  filesCopied=${copied}  bytes=${(totalBytes/1024/1024).toFixed(1)}MB  failedRows=${failedRows}`)
}

main().catch(e => { console.error(e); process.exit(1) })
