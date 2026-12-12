// scripts/guides/capture-guide-figures.mjs
//
// Captures the staff-guide figures in public/guides/ from the synthetic guide
// world, on the LOCAL stack. Never point this at production: the guides were
// first captured there and leaked real names into the repository (#1444).
//
//   set -a; . e2e/fixtures/test-env.sh; set +a
//   node e2e/fixtures/seed-db.mjs
//   node scripts/guides/seed-guide-world.mjs
//   npm run build && npx next start -p 4000      # or `npm run dev`
//   node scripts/guides/capture-guide-figures.mjs            # every figure
//   node scripts/guides/capture-guide-figures.mjs dar nav    # some sections
//
// Each section lives in scripts/guides/capture/<name>.mjs and exports
// `capture(h)`, h = { browser, ...lib-guide-capture helpers }; the file names
// it writes are the ones the guide pages already reference, so the pages never
// change when the figures are refreshed. The four "Setting up your posts"
// figures have their own script (capture-post-setup-figures.mjs).

import { STORY_CAPTURE_SECTIONS, assertCaptureDay, todayPHT } from './guide-world.mjs'
import * as lib from './lib-guide-capture.mjs'

const SECTIONS = ['nav', 'home', 'dar', 'inspections-portal', 'roster', 'requests', 'dmc', 'audits', 'deviation', 'ddo', 'notifications', 'training', 'licences', 'inspections-admin']

const only = process.argv.slice(2).filter((a) => !a.startsWith('-'))
const unknown = only.filter((s) => !SECTIONS.includes(s))
if (unknown.length) throw new Error(`[guides] unknown section(s) ${unknown.join(', ')} — sections: ${SECTIONS.join(', ')}`)
const todo = only.length ? SECTIONS.filter((s) => only.includes(s)) : SECTIONS

// Refuse before any browser work, when a story section is selected, on a day of the cut-off where the
// story's example days are off the page (a run of only other sections, e.g. nav, works any day).
assertCaptureDay(todayPHT(), todo, STORY_CAPTURE_SECTIONS)

const browser = await lib.launch()
try {
  for (const name of todo) {
    const mod = await import(`./capture/${name}.mjs`)
    await mod.capture({ ...lib, browser })
    console.log(`[guides] captured ${name}`)
  }
} finally {
  await browser.close()
}
