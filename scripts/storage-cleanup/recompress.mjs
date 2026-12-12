// scripts/storage-cleanup/recompress.mjs
//
// Recompresses oversized JPEGs in the `photos` bucket in place.
// JPEG -> JPEG only: path is preserved, no DB rewrite needed.
// HEIC is skipped (handled separately if at all).
//
// Run from worktree root:
//   node --env-file=/Users/jamila/Desktop/Claude/Projects/eaglewatch/.worktrees/foundation/.env.local scripts/storage-cleanup/recompress.mjs --dry-run
//   node --env-file=/Users/jamila/Desktop/Claude/Projects/eaglewatch/.worktrees/foundation/.env.local scripts/storage-cleanup/recompress.mjs

import { createClient } from '@supabase/supabase-js'
import sharp from 'sharp'
import { writeFileSync, existsSync, readFileSync } from 'node:fs'

const BUCKET = 'photos'
const SIZE_THRESHOLD_BYTES = 500 * 1024
const TARGET_MAX_DIM = 1600
const TARGET_QUALITY = 70
const DRY_RUN = process.argv.includes('--dry-run')
const LIMIT = (() => {
  const i = process.argv.indexOf('--limit')
  return i > -1 ? parseInt(process.argv[i+1], 10) : Infinity
})()
const PROGRESS_FILE = 'scripts/storage-cleanup/recompress-progress.json'

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!URL || !KEY) throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY')

const supabase = createClient(URL, KEY, { auth: { persistSession: false } })

const done = existsSync(PROGRESS_FILE)
  ? new Set(JSON.parse(readFileSync(PROGRESS_FILE, 'utf8')))
  : new Set()

function saveProgress() {
  writeFileSync(PROGRESS_FILE, JSON.stringify([...done]))
}

async function getCandidates() {
  const { data, error } = await supabase.rpc('list_oversized_photos', {
    threshold_bytes: SIZE_THRESHOLD_BYTES,
  })
  if (error) throw error
  // JPEG only — skip HEIC for safety in this pass
  return data.filter(r => r.mimetype === 'image/jpeg')
}

async function recompressOne(row) {
  const dl = await supabase.storage.from(BUCKET).download(row.name)
  if (dl.error) throw dl.error
  const inputBuf = Buffer.from(await dl.data.arrayBuffer())

  const outBuf = await sharp(inputBuf)
    .rotate()
    .resize({ width: TARGET_MAX_DIM, height: TARGET_MAX_DIM, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: TARGET_QUALITY, mozjpeg: true })
    .toBuffer()

  // Skip if recompression would not save at least 20%
  if (outBuf.length > inputBuf.length * 0.8) {
    return { name: row.name, oldSize: inputBuf.length, newSize: inputBuf.length, skipped: 'no-gain' }
  }

  if (!DRY_RUN) {
    const up = await supabase.storage.from(BUCKET).upload(row.name, outBuf, {
      contentType: 'image/jpeg',
      upsert: true,
      cacheControl: '3600',
    })
    if (up.error) throw up.error
  }

  return { name: row.name, oldSize: inputBuf.length, newSize: outBuf.length, skipped: null }
}

async function main() {
  console.log(`Mode: ${DRY_RUN ? 'DRY RUN' : 'LIVE'} | limit: ${LIMIT === Infinity ? 'none' : LIMIT}`)
  const all = await getCandidates()
  console.log(`Candidates: ${all.length} JPEGs > ${SIZE_THRESHOLD_BYTES} bytes`)
  const todo = all.filter(r => !done.has(r.name)).slice(0, LIMIT)
  console.log(`Already processed: ${done.size} | this run: ${todo.length}`)

  let saved = 0, processed = 0, failed = 0, skipped = 0
  let i = 0
  for (const row of todo) {
    i++
    try {
      const r = await recompressOne(row)
      if (r.skipped) {
        skipped++
      } else {
        saved += r.oldSize - r.newSize
        processed++
        if (!DRY_RUN) done.add(row.name)
      }
      if (i % 25 === 0) {
        console.log(`  ...${i}/${todo.length}  processed:${processed} skipped:${skipped} failed:${failed}  saved: ${(saved/1024/1024).toFixed(1)} MB`)
        if (!DRY_RUN) saveProgress()
      }
    } catch (e) {
      failed++
      console.error(`  FAIL ${row.name}: ${e.message || e}`)
    }
  }
  if (!DRY_RUN) saveProgress()
  console.log(`\nDone. processed=${processed} skipped=${skipped} failed=${failed}  freed ~${(saved/1024/1024).toFixed(1)} MB`)
}

main().catch(e => { console.error(e); process.exit(1) })
