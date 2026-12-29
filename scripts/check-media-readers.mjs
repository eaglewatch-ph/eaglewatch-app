#!/usr/bin/env node
// scripts/check-media-readers.mjs  -  `npm run lint:media-readers`
//
// One shared reader for every stored photo link format: a page or export turns a stored photo / video value into an address
// with photoHref (lib/storage/media-href.ts). This fails on code outside lib/storage/ that builds such an address itself
// (getPublicUrl / createSignedUrl on the photos or videos bucket, or a written-out public link), unless the file is listed
// below as a writer: it makes the link of the file it has just uploaded. Test files are not scanned.
// Exit 0 clean, 1 findings, 2 the guard itself is blind (its self-test or a listed writer no longer matches).
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const WRITERS = [
  'app/dashboard/admin/manhour/dar/[detachment_id]/[date]/photo-actions.ts',
  'app/dashboard/reports/guard/soundoff/actions.ts',
  'app/dashboard/reports/securityassistant/inspection/det/actions.ts',
  'app/dashboard/reports/securityassistant/mcdonalds/inspection/actions.ts',
  'app/dashboard/reports/securityassistant/planet-sports/inspection/actions.ts',
  'app/dashboard/reports/securityassistant/planet-sports/inspection/det/actions.ts',
  'app/dashboard/reports/securityassistant/soundoff/actions.ts',
  'app/dashboard/supervisors-portal/daily-reports/actions.ts',
  // Movement attachments have their own route; this maps their legacy form.
  'lib/movements/attachment-ref.ts',
]

export function findings(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const names = [...code.matchAll(/const\s+(\w+)\s*=\s*['"](?:photos|videos)['"]/g)].map((m) => m[1])
  const bucket = `(?:['"](?:photos|videos)['"]${names.map((n) => `|${n}\\b`).join('')})`
  const call = new RegExp(`\\.from\\(\\s*${bucket}\\s*\\)\\s*\\.(?:getPublicUrl|createSignedUrls?)\\b`, 'g')
  const literal = /\/object\/public\/(?:photos|videos)\b/g
  return [...code.matchAll(call), ...code.matchAll(literal)].map((m) => m[0].replace(/\s+/g, ''))
}

const PLANTED = [
  "supabase.storage.from('photos').getPublicUrl(p)",
  "admin\n  .storage.from('videos')\n  .createSignedUrl(p, 60)",
  "const BUCKET = 'photos'\nadmin.storage.from(BUCKET).getPublicUrl(p)",
  '`${base}/storage/v1/object/public/photos/${p}`',
]
const DECOYS = ["supabase.storage.from('client-logos').getPublicUrl(p)", "// from('photos').getPublicUrl(p)", "from('photos').upload(p, f)"]
if (PLANTED.some((s) => findings(s).length === 0) || DECOYS.some((s) => findings(s).length > 0)) {
  console.error('check-media-readers: self-test failed, the matcher is blind or over-reaching')
  process.exit(2)
}

const files = execFileSync('git', ['ls-files', 'app', 'lib', 'components'], { encoding: 'utf8' })
  .split('\n')
  .filter((f) => /\.tsx?$/.test(f) && !/(__tests__|\.test\.)/.test(f) && !f.startsWith('lib/storage/'))
const found = new Map(files.map((f) => [f, findings(readFileSync(f, 'utf8'))]).filter(([, hits]) => hits.length > 0))

const stale = WRITERS.filter((f) => !found.has(f))
const offenders = [...found].filter(([f]) => !WRITERS.includes(f))
if (offenders.length > 0) {
  console.error('check-media-readers: use photoHref (lib/storage/media-href.ts) for a stored photo or video:')
  for (const [f, hits] of offenders) console.error(`  ${f}: ${hits.join(', ')}`)
  process.exit(1)
}
if (stale.length > 0 || files.length < 500) {
  console.error(`check-media-readers: ${files.length} files scanned; listed writers with no match: ${stale.join(', ') || 'none'}`)
  process.exit(2)
}
console.log(`check-media-readers: ${files.length} files, no violations`)
