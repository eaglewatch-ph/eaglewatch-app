// PR B §6.1: the preset merge changes ONLY a leading zero (12-hour hour; day for PaddedDay).
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { formatPhtDateTime, PHT_DATETIME_PRESETS } from '../pht-datetime'
import { RENAME_B, expectedFromLegacy, decodeInput } from '../../../scripts/lib/pht-datetime-cases.mjs'

type Row = { id: string; retired: string; to: keyof typeof PHT_DATETIME_PRESETS; opts: Record<string, unknown> | null; input: { kind: string; value: unknown }; old: string; new: string }
const { rows } = JSON.parse(readFileSync(fileURLToPath(new URL('./pht-datetime.migration-b.fixtures.json', import.meta.url)), 'utf8')) as { rows: Row[] }

describe('PR B preset merge', () => {
  it('1. new === expectedFromLegacy(old) for every row', () => {
    expect(rows.filter((r) => r.new !== expectedFromLegacy(r.old, r.retired)).map((r) => `${r.id}: ${r.old} → ${r.new}`)).toEqual([])
  })
  it('2. every hour12:false row is byte-identical (the …PaddedDay… presets differ only by the day zero)', () => {
    const h24 = rows.filter((r) => r.opts?.hour12 === false)
    expect(h24.length).toBeGreaterThan(0)
    const dayZero = (s: string) => s.replace(/^((?:\w{3}, )?\w{3}) 0(\d),/, '$1 $2,')
    const bad = h24.filter((r) => r.new !== (/PaddedDay/.test(r.retired) ? dayZero(r.old) : r.old)).map((r) => r.id)
    expect(bad).toEqual([])
    // the hour itself is never touched in 24-hour output, even for the PaddedDay presets
    expect(h24.filter((r) => r.new.split(', ').pop() !== r.old.split(', ').pop()).map((r) => r.id)).toEqual([])
  })
  it('3. non-vacuous: every retired preset changes at least one row', () => {
    for (const retired of Object.keys(RENAME_B)) expect(rows.some((r) => r.retired === retired && r.new !== r.old), retired).toBe(true)
  })
  it('the helper prints the mapped "new" text under the new preset name', () => {
    const bad = rows.filter((r) => {
      const v = decodeInput(r.input)
      const got = r.opts === null ? formatPhtDateTime(v as string, r.to) : formatPhtDateTime(v as string, r.to, r.opts)
      return got !== r.new
    }).map((r) => r.id)
    expect(bad).toEqual([])
  })
  it('exactly the 9 PR B presets exist', () => {
    expect(Object.keys(PHT_DATETIME_PRESETS).sort()).toEqual(['long', 'medium', 'mediumSeconds', 'mediumZone', 'monthDay', 'numeric', 'short', 'weekdayLong', 'weekdayMedium'])
  })
})
