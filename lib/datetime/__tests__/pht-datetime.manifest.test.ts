// Per-site oracle (spec §2): for every manifest entry — the COMPLETE pre-edit signature of
// one legacy call — formatPhtDateTime(value, preset, overrides) prints exactly what that
// legacy call printed, byte-for-byte, for every instant of the fixture matrix.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { formatPhtDateTime, PHT_DATETIME_PRESETS, type PhtDateTimePreset, type PhtDateTimeOptions } from '../pht-datetime'
import { RENAME_B, expectedFromLegacy } from '../../../scripts/lib/pht-datetime-cases.mjs'

// The PR A manifest is a historical record: its `preset` may be one PR B retired (RENAME_B).
type Entry = { id: string; method: string; locale: string; options: Intl.DateTimeFormatOptions; preset: string; overrides: PhtDateTimeOptions }
const renamed = (p: string) => ((RENAME_B as Record<string, string>)[p] ?? p) as PhtDateTimePreset
const read = (rel: string) => JSON.parse(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'))
const manifest = read('../../../scripts/codemods/datetime-presets.manifest.json') as { count: number; entries: Entry[] }
const fixture = read('./pht-datetime.fixtures.json') as { instants: { label: string; iso: string }[] }

/** Reconciled count on the build base (Task 4 Step 7). Change only with a reconciliation. */
const EXPECTED_SITES = 157

describe('datetime-presets manifest', () => {
  it('has the reconciled number of unique sites, each naming a real preset', () => {
    expect(manifest.entries.length).toBe(EXPECTED_SITES)
    expect(manifest.count).toBe(EXPECTED_SITES)
    expect(new Set(manifest.entries.map((e) => e.id)).size).toBe(EXPECTED_SITES)
    for (const e of manifest.entries) expect(Object.keys(PHT_DATETIME_PRESETS)).toContain(renamed(e.preset))
    for (const e of manifest.entries) for (const k of Object.keys(e.overrides)) expect(['hour12', 'timeZone']).toContain(k)
  })

  it('every site: helper === the legacy call rebuilt from its full signature (byte-exact; PR B-retired presets: only the allowed leading-zero change)', () => {
    const bad: string[] = []
    for (const e of manifest.entries) {
      const opts = Object.keys(e.overrides).length ? e.overrides : undefined
      for (const { label, iso } of fixture.instants) {
        for (const value of [new Date(iso), iso]) {
          const legacy = e.method === 'DateTimeFormat'
            ? new Intl.DateTimeFormat(e.locale, e.options).format(new Date(iso))
            : new Date(iso).toLocaleString(e.locale, e.options)
          const got = formatPhtDateTime(value, renamed(e.preset), opts)
          const want = e.preset in RENAME_B ? expectedFromLegacy(legacy, e.preset) : legacy
          if (got !== want) bad.push(`${e.id} ${label}: ${JSON.stringify(got)} ≠ ${JSON.stringify(want)}`)
        }
      }
    }
    expect(bad).toEqual([])
  })
})
