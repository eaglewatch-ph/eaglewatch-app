#!/usr/bin/env node
// scripts/check-media-readers.mjs  -  `npm run lint:media-readers`
//
// One shared reader for every stored photo link format: a page or export turns a stored photo / video value into an address
// with photoHref (lib/storage/media-href.ts). This fails on code that builds such an address itself (getPublicUrl /
// createSignedUrl on the photos or videos bucket, or a written-out public link). Inside lib/storage/ signing is legitimate,
// but a public link is not: getPublicUrl is refused for every bucket except a literal 'client-logos', and a written-out public
// link is allowed only in media-href.ts (stored photos served straight from storage). Test files are not scanned.
// Exit 0 clean, 1 findings, 2 the guard itself is blind (its self-test or a listed exception no longer matches).
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const ALLOWED = [
  // Movement attachments have their own route; this maps their legacy form.
  'lib/movements/attachment-ref.ts',
  // The only place that builds a public photo or video link.
  'lib/storage/media-href.ts',
]

export function findings(source, file = '') {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const names = [...code.matchAll(/const\s+(\w+)\s*=\s*['"](?:photos|videos)['"]/g)].map((m) => m[1])
  const bucket = `(?:['"](?:photos|videos)['"]${names.map((n) => `|${n}\\b`).join('')})`
  const inStorage = file.startsWith('lib/storage/')
  const call = inStorage
    // Any bucket there may be a variable, so every getPublicUrl but the logos' is refused.
    ? /(?<!\.from\(\s*['"]client-logos['"]\s*\)\s*)\.getPublicUrl\b/g
    : new RegExp(`\\.from\\(\\s*${bucket}\\s*\\)\\s*\\.(?:getPublicUrl|createSignedUrls?)\\b`, 'g')
  const literal = /\/object\/public\/(?:(?:photos|videos)\b|\$\{)/g
  return [...code.matchAll(call), ...code.matchAll(literal)].map((m) => m[0].replace(/\s+/g, ''))
}

const PLANTED = [
  "supabase.storage.from('photos').getPublicUrl(p)",
  "admin\n  .storage.from('videos')\n  .createSignedUrl(p, 60)",
  "const BUCKET = 'photos'\nadmin.storage.from(BUCKET).getPublicUrl(p)",
  '`${base}/storage/v1/object/public/photos/${p}`',
  '`${base}/storage/v1/object/public/${bucket}/${p}`',
]
const DECOYS = ["supabase.storage.from('client-logos').getPublicUrl(p)", "// from('photos').getPublicUrl(p)", "from('photos').upload(p, f)"]
// Inside lib/storage/: a public link in any spelling is seen, signing and the logos' public link are not.
const STORAGE_PLANTED = [
  'supabase.storage.from(bucket).getPublicUrl(p)',
  'supabase.storage\n  .from(opts.bucket)\n  .getPublicUrl(p)',
  "supabase.storage.from('photos').getPublicUrl(p)",
  '`${base}/storage/v1/object/public/${ref.bucket}/${ref.key}`',
]
const STORAGE_DECOYS = [
  "supabase.storage.from('client-logos').getPublicUrl(p)",
  'createAdminClient().storage.from(bucket).createSignedUrl(key, 60)',
  "admin.storage.from('photos').createSignedUrl(key, 60)",
]
const IN_STORAGE = 'lib/storage/planted.ts'
if (PLANTED.some((s) => findings(s).length === 0) || DECOYS.some((s) => findings(s).length > 0)
  || STORAGE_PLANTED.some((s) => findings(s, IN_STORAGE).length === 0) || STORAGE_DECOYS.some((s) => findings(s, IN_STORAGE).length > 0)) {
  console.error('check-media-readers: self-test failed, the matcher is blind or over-reaching')
  process.exit(2)
}

const files = execFileSync('git', ['ls-files', 'app', 'lib', 'components'], { encoding: 'utf8' })
  .split('\n')
  .filter((f) => /\.tsx?$/.test(f) && !/(__tests__|\.test\.)/.test(f))
const found = new Map(files.map((f) => [f, findings(readFileSync(f, 'utf8'), f)]).filter(([, hits]) => hits.length > 0))

const stale = ALLOWED.filter((f) => !found.has(f))
const offenders = [...found].filter(([f]) => !ALLOWED.includes(f))
if (offenders.length > 0) {
  console.error('check-media-readers: use photoHref (lib/storage/media-href.ts) for a stored photo or video:')
  for (const [f, hits] of offenders) console.error(`  ${f}: ${hits.join(', ')}`)
  process.exit(1)
}
if (stale.length > 0 || files.length < 500 || !files.includes('lib/storage/upload-photo.ts')) {
  console.error(`check-media-readers: ${files.length} files scanned; listed exceptions with no match: ${stale.join(', ') || 'none'}`)
  process.exit(2)
}
console.log(`check-media-readers: ${files.length} files, no violations`)
