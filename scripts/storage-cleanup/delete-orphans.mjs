// scripts/storage-cleanup/delete-orphans.mjs
//
// Deletes orphan storage objects listed in the manifest CSV.
// Uses @supabase/supabase-js's storage.remove() so the underlying
// S3 blob is removed (not just the row).
//
// Run:
//   node --env-file=/Users/jamila/Desktop/Claude/Projects/eaglewatch/.worktrees/foundation/.env.local \
//        scripts/storage-cleanup/delete-orphans.mjs

import { createClient } from '@supabase/supabase-js'
import { readFileSync } from 'node:fs'

const BUCKET = 'photos'
// Manifest removed from the tree on 2026-11-27 (job finished; it lives only in git history): a fresh manifest is needed to run this again.
const CSV = 'scripts/storage-cleanup/orphan-manifest-2026-05-18.csv'
const BATCH = 100

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!URL || !KEY) throw new Error('Missing env vars')

const supabase = createClient(URL, KEY, { auth: { persistSession: false } })

const lines = readFileSync(CSV, 'utf8').trim().split('\n').slice(1)
const paths = lines.map(l => {
  const m = l.match(/^"[^"]+","([^"]+)",/)
  return m ? m[1] : null
}).filter(Boolean)

console.log(`paths to delete: ${paths.length}`)

let deleted = 0, failed = 0
for (let i = 0; i < paths.length; i += BATCH) {
  const batch = paths.slice(i, i + BATCH)
  const { data, error } = await supabase.storage.from(BUCKET).remove(batch)
  if (error) {
    failed += batch.length
    console.error(`batch ${i / BATCH + 1} ERROR: ${error.message}`)
  } else {
    deleted += data?.length ?? 0
    console.log(`batch ${i / BATCH + 1}: removed ${data?.length ?? 0} (cumulative: ${deleted}/${paths.length})`)
  }
}

console.log(`\nDone. deleted=${deleted}  failed=${failed}`)
