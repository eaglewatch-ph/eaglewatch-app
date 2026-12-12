// scripts/guides/seed-guide-world.mjs
//
// Seeds the synthetic "guide world" (scripts/guides/guide-world.mjs) that the
// staff-guide figures and PDFs are captured against — LOCAL stack only.
//
//   set -a; . e2e/fixtures/test-env.sh; set +a     # or a private stack's env
//   node e2e/fixtures/seed-db.mjs                   # base e2e fixtures
//   node scripts/guides/seed-guide-world.mjs        # every section, in order
//   node scripts/guides/seed-guide-world.mjs dar    # base + just these sections
//   node scripts/guides/seed-guide-world.mjs --revert          # everything
//   node scripts/guides/seed-guide-world.mjs --revert dar      # just these (base stays)
//
// Each section lives in scripts/guides/world/<name>.mjs and exports
// `seed(ctx)` and `revert(ctx)`; ctx = { sb, run, password, today }. Seeding is
// idempotent (fixed ids, upserts) and dated relative to TODAY in Philippine
// time, so re-seed on the day you capture (and, for the story sections dar/inspections/dmc, only on a day that fits the cut-off: see
// assertCaptureDay in guide-world.mjs and scripts/guides/README.md). --revert runs the sections in
// reverse order and removes every row they own.

import { serviceClient, env } from './lib-guide-auth.mjs'
import { STORY_SEED_SECTIONS, assertCaptureDay, todayPHT } from './guide-world.mjs'

// Order matters: later sections read rows the earlier ones wrote.
const SECTIONS = ['base', 'dar', 'inspections', 'roster', 'requests', 'dmc', 'audits', 'deviation', 'notifications', 'training', 'ddo', 'home', 'licences']

const args = process.argv.slice(2)
const revert = args.includes('--revert')
const only = args.filter((a) => !a.startsWith('-'))
const unknown = only.filter((s) => !SECTIONS.includes(s))
if (unknown.length) throw new Error(`[guides] unknown section(s) ${unknown.join(', ')} — sections: ${SECTIONS.join(', ')}`)
// Seeding a section always (re)seeds base first; reverting a section leaves base alone.
const todo = only.length ? SECTIONS.filter((s) => (s === 'base' && !revert) || only.includes(s)) : SECTIONS

// The story's example days are counted back from today and the pages show only the current cut-off, so
// seeding a story section (dar, inspections, dmc) on the wrong day of a cut-off would leave figures missing.
// Reverting, and seeding only other sections, work on any day.
if (!revert) assertCaptureDay(todayPHT(), todo, STORY_SEED_SECTIONS)

const sb = serviceClient()
const { password } = env()

async function run(label, p) {
  const { error } = await p
  if (error) throw new Error(`[guides] ${label}: ${error.message}`)
}

const ctx = { sb, run, password, today: todayPHT() }

if (revert) {
  for (const name of [...todo].reverse()) {
    const mod = await import(`./world/${name}.mjs`)
    await mod.revert(ctx)
    console.log(`[guides] reverted ${name}`)
  }
} else {
  for (const name of todo) {
    const mod = await import(`./world/${name}.mjs`)
    await mod.seed(ctx)
    console.log(`[guides] seeded ${name}`)
  }
  console.log(`[guides] guide world ready for ${ctx.today}`)
}
