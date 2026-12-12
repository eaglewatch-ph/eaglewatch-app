#!/usr/bin/env node
// Recompress oversized photos already in the Supabase `photos` bucket.
//
// Why: lib/compress-image.ts now targets ~500 KB on new uploads, but legacy
// uploads from before that change can be much larger (3–4 MB phone JPEGs).
// This script lists the bucket, finds files above THRESHOLD_BYTES, downloads
// each, re-encodes via sharp at the same size/quality ladder the browser
// uses, and re-uploads to the same path so DB references don't change.
//
// Run:
//   NEXT_PUBLIC_SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
//     node scripts/recompress-photos.mjs [--dry-run] [--threshold-kb=800]
//
// Defaults to --dry-run so you can see what would change before committing.
//
// Requires: `npm i -D sharp` (one-time, only used by this script).

import { register } from 'node:module'
import { createClient } from '@supabase/supabase-js'
import sharp from 'sharp'

// The browser upload ladder itself (lib/compress-image.ts), so re-encoded files
// match what new uploads produce. Canvas quality is 0-1, sharp's is 0-100.
register('./alias-hook.mjs', import.meta.url)
const { COMPRESSION_ATTEMPTS, COMPRESSION_TARGET_BYTES } = await import('@/lib/compress-image')
const ATTEMPTS = COMPRESSION_ATTEMPTS.map((a) => ({ dim: a.dim, quality: Math.round(a.quality * 100) }))
const TARGET_BYTES = COMPRESSION_TARGET_BYTES

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const SERVICE_KEY  = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error('Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in env.')
  process.exit(1)
}

const args = new Set(process.argv.slice(2))
const dryRun = args.has('--dry-run') || args.size === 0
const thresholdArg = [...args].find((a) => a.startsWith('--threshold-kb='))
const THRESHOLD_BYTES = (thresholdArg ? parseInt(thresholdArg.split('=')[1], 10) : 800) * 1024

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } })

async function recompressBuffer(buf) {
  let best = null
  for (const a of ATTEMPTS) {
    const out = await sharp(buf)
      .rotate() // honor EXIF orientation so we don't lose it on re-encode
      .resize({ width: a.dim, height: a.dim, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: a.quality, mozjpeg: true })
      .toBuffer()
    if (!best || out.length < best.length) best = out
    if (best.length <= TARGET_BYTES) break
  }
  return best
}

async function listAll(prefix = '', acc = []) {
  // Supabase storage list is limited to one folder at a time; recurse.
  const { data, error } = await supabase.storage.from('photos').list(prefix, {
    limit: 1000, sortBy: { column: 'name', order: 'asc' },
  })
  if (error) throw error
  for (const item of data ?? []) {
    if (item.id === null) {
      // Folder
      await listAll(prefix ? `${prefix}/${item.name}` : item.name, acc)
    } else {
      acc.push({
        path: prefix ? `${prefix}/${item.name}` : item.name,
        size: item.metadata?.size ?? 0,
        mime: item.metadata?.mimetype ?? '',
      })
    }
  }
  return acc
}

async function main() {
  console.log(`Scanning photos bucket… (threshold: ${(THRESHOLD_BYTES / 1024).toFixed(0)} KB, target: ${(TARGET_BYTES / 1024).toFixed(0)} KB)`)
  const all = await listAll()
  const candidates = all.filter((o) =>
    o.size > THRESHOLD_BYTES && (o.mime.startsWith('image/') || /\.(jpe?g|png|webp|heic)$/i.test(o.path))
  )
  console.log(`${all.length} total objects; ${candidates.length} above threshold.`)
  if (candidates.length === 0) return
  const totalBefore = candidates.reduce((s, o) => s + o.size, 0)
  console.log(`Bytes in candidates: ${(totalBefore / 1024 / 1024).toFixed(1)} MB`)

  if (dryRun) {
    console.log('\nDRY RUN — re-run without --dry-run to actually overwrite. First 10 candidates:')
    for (const c of candidates.slice(0, 10)) {
      console.log(`  ${c.path}\t${(c.size / 1024).toFixed(0)} KB\t${c.mime}`)
    }
    return
  }

  let okCount = 0, skipCount = 0, errCount = 0, savedBytes = 0
  for (const c of candidates) {
    try {
      const { data: blob, error: dlErr } = await supabase.storage.from('photos').download(c.path)
      if (dlErr || !blob) { errCount++; console.error(`download fail ${c.path}: ${dlErr?.message}`); continue }
      const inBuf = Buffer.from(await blob.arrayBuffer())
      const outBuf = await recompressBuffer(inBuf)
      if (!outBuf || outBuf.length >= inBuf.length) { skipCount++; continue }
      const { error: upErr } = await supabase.storage.from('photos').upload(c.path, outBuf, {
        contentType: 'image/jpeg', upsert: true,
      })
      if (upErr) { errCount++; console.error(`upload fail ${c.path}: ${upErr.message}`); continue }
      okCount++
      savedBytes += inBuf.length - outBuf.length
      if (okCount % 25 === 0) console.log(`… ${okCount}/${candidates.length} processed, saved ${(savedBytes / 1024 / 1024).toFixed(1)} MB so far`)
    } catch (e) {
      errCount++
      console.error(`error on ${c.path}:`, e?.message ?? e)
    }
  }
  console.log(`\nDone. ${okCount} recompressed, ${skipCount} skipped (already small), ${errCount} errors.`)
  console.log(`Storage saved: ${(savedBytes / 1024 / 1024).toFixed(1)} MB`)
}

main().catch((e) => { console.error(e); process.exit(1) })
