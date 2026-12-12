#!/usr/bin/env node
// Guard against static Supabase realtime channel topics.
//
// `supabase.channel(topic)` DEDUPES by topic, and `lib/supabase/client.ts`
// returns a module-singleton browser client, so a STATIC string-literal topic —
// `supabase.channel('name')` — returns the PREVIOUS, still-joined channel on any
// re-subscribe (React StrictMode double-mount, navigating back to a page, a
// visibility/retry reconnect, or an effect re-run). Adding a postgres_changes
// listener to an already-subscribed channel then throws
//   "cannot add `postgres_changes` callbacks for realtime:<topic> after `subscribe()`"
// and crashes the page into the error boundary.
//
// Fix: give every channel a UNIQUE topic per (re)subscribe — a template with a
// random suffix `name:${Math.random().toString(36).slice(2)}` (for channels that
// re-subscribe over their lifetime) or a per-instance `useId()` suffix.
// See the realtime-channel-dedupe reference.
//
// Run locally: `node scripts/check-static-channels.mjs` (also wired into CI).
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { staticTopicHits } from './lib/static-channel-matchers.mjs'

const ROOTS = ['app', 'components', 'lib']
const CODE_EXT = /\.(ts|tsx)$/

const offenders = []

function walk(dir) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue
    const p = join(dir, entry)
    const s = statSync(p)
    if (s.isDirectory()) walk(p)
    else if (CODE_EXT.test(entry)) {
      const src = readFileSync(p, 'utf8')
      for (const { line, text } of staticTopicHits(src)) {
        offenders.push(`${p}:${line}:  ${text}`)
      }
    }
  }
}

for (const r of ROOTS) walk(r)

if (offenders.length > 0) {
  console.error('✖ Static Supabase realtime channel topic(s) found:\n')
  for (const o of offenders) console.error('  ' + o)
  console.error(
    '\nSupabase channel topics MUST be unique per (re)subscribe. A static topic\n' +
      'dedupes to the previous still-joined channel on the singleton client and\n' +
      'throws "cannot add `postgres_changes` callbacks ... after `subscribe()`".\n' +
      'Use a template with a unique suffix, e.g.\n' +
      '  supabase.channel(`name:${Math.random().toString(36).slice(2)}`)\n' +
      'or a per-instance useId() suffix. See the realtime-channel-dedupe reference.',
  )
  process.exit(1)
}

console.log('✔ No static Supabase realtime channel topics.')
