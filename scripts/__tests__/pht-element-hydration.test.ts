// @vitest-environment jsdom
import { expect, it } from 'vitest'
import fixture from '@/lib/datetime/__tests__/pht-datetime.fixtures.json'
import { buildCases, compareCase } from '../lib/pht-element-hydration.mjs'

type ElementCase = {
  kind?: string; value?: string | null; preset?: string; hour12?: boolean; title?: boolean | string
  fallback?: string; timeZone?: string; className?: string; ymd?: string | null; instant?: string | null; month?: string
}

it('covers every preset × hour12, a title case per preset, null, fallback and invalid', () => {
  const cs: ElementCase[] = buildCases(fixture)
  for (const p of fixture.presets) for (const h of [true, false]) expect(cs.some((c) => c.preset === p && c.hour12 === h && c.value)).toBe(true)
  for (const p of fixture.presets) expect(cs.some((c) => c.preset === p && c.title === true)).toBe(true)
  expect(cs.some((c) => c.value === null)).toBe(true)
  expect(cs.some((c) => c.value === null && c.fallback === '')).toBe(true)
  expect(cs.some((c) => c.value === 'not-a-date')).toBe(true)
})

it('compareCase reports tag, datetime, title, class and text differences; null when equal', () => {
  const mk = (html: string) => { const d = document.createElement('div'); d.innerHTML = html; return d.firstElementChild! }
  const base = '<time datetime="2026-10-04T12:05:09.000Z" class="t" title="Sun">Oct 4</time>'
  expect(compareCase(mk(base), mk(base))).toBeNull()
  expect(compareCase(mk(base), mk(base.replace('title="Sun"', 'title="Mon"')))).toMatch(/title/)
  expect(compareCase(mk(base), mk(base.replace('09.000Z', '10.000Z')))).toMatch(/datetime/)
  expect(compareCase(mk(base), mk(base.replace('Oct 4<', 'Oct 5<')))).toMatch(/text/)
  expect(compareCase(mk(base), mk(base.replace(/time/g, 'span')))).toMatch(/tag/)
  expect(compareCase(mk(base), mk(base.replace('class="t"', 'class="u"')))).toMatch(/class/)
})


it('buildCases keeps the PR D datetime cases (no kind) and adds the PR D deferred arms: custom title, timeZone, className', () => {
  const cs: ElementCase[] = buildCases(fixture)
  const dt = cs.filter((c) => c.kind === undefined)
  expect(dt.length).toBeGreaterThanOrEqual(fixture.presets.length * 14)
  expect(dt.every((c) => 'preset' in c)).toBe(true)
  expect(dt.some((c) => typeof c.title === 'string' && c.title !== '')).toBe(true)
  expect(dt.some((c) => c.timeZone === 'UTC')).toBe(true)
  expect(dt.some((c) => typeof c.className === 'string' && c.className !== '')).toBe(true)
})

it('buildCases covers <PhtDate> (ymd + instant modes) and <PhtTime>: every arm, invalid, null and title', () => {
  const cs: ElementCase[] = buildCases(fixture)
  const date = cs.filter((c) => c.kind === 'date')
  const time = cs.filter((c) => c.kind === 'time')
  const ymd = date.filter((c) => 'ymd' in c)
  const inst = date.filter((c) => 'instant' in c)
  expect(ymd.some((c) => c.ymd === '2024-02-29')).toBe(true)
  expect(ymd.some((c) => c.ymd === '2026-02-30')).toBe(true)          // non-existent day: strict parser -> <span> "Invalid Date", no dateTime
  expect(ymd.some((c) => c.ymd === 'not-a-date')).toBe(true)
  expect(ymd.some((c) => c.ymd === null)).toBe(true)
  expect(ymd.some((c) => typeof c.title === 'string')).toBe(true)
  expect(ymd.some((c) => typeof c.className === 'string')).toBe(true)
  for (const m of [undefined, 'short', 'long']) expect(inst.some((c) => typeof c.instant === 'string' && c.month === m)).toBe(true)
  expect(inst.some((c) => c.title === true)).toBe(true)
  expect(inst.some((c) => typeof c.title === 'string')).toBe(true)
  expect(inst.some((c) => c.instant === 'not-a-date')).toBe(true)
  expect(inst.some((c) => c.instant === null)).toBe(true)
  expect(inst.some((c) => c.instant === '')).toBe(true)
  for (const h of [undefined, true, false]) expect(time.some((c) => typeof c.value === 'string' && c.value !== 'not-a-date' && c.hour12 === h)).toBe(true)
  expect(time.some((c) => c.title === true && c.hour12 === false)).toBe(true)
  expect(time.some((c) => c.title === true && c.hour12 === undefined)).toBe(true)
  expect(time.some((c) => c.value === 'not-a-date')).toBe(true)
  expect(time.some((c) => c.value === null)).toBe(true)
  expect(time.some((c) => c.value === '')).toBe(true)
})

it('compareCase compares EVERY attribute: a client-only or server-only attribute is a difference (recorded mutation: data-x)', () => {
  const mk = (html: string) => { const d = document.createElement('div'); d.innerHTML = html; return d.firstElementChild! }
  const base = '<time datetime="2026-10-04" class="t">October 4, 2026</time>'
  const withX = '<time datetime="2026-10-04" class="t" data-x="1">October 4, 2026</time>'
  expect(compareCase(mk(base), mk(withX))).toMatch(/data-x/)
  expect(compareCase(mk(withX), mk(base))).toMatch(/data-x/)
  expect(compareCase(mk(withX), mk(withX.replace('"1"', '"2"')))).toMatch(/data-x "1" ≠ "2"/)
  // attribute ORDER is not a difference
  expect(compareCase(mk(base), mk('<time class="t" datetime="2026-10-04">October 4, 2026</time>'))).toBeNull()
  // the first differing attribute (sorted by name) is the one named
  expect(compareCase(mk('<time class="a" title="x">t</time>'), mk('<time class="b" title="y">t</time>'))).toMatch(/^class /)
})

it('buildCases pins non-existent days for all three components (V8 rolls them over, JavaScriptCore does not)', () => {
  const cs: ElementCase[] = buildCases(fixture)
  const od = (c: ElementCase, k: 'value' | 'instant') => typeof c[k] === 'string' && /^2026-(02-30|04-31|02-29)/.test(c[k] as string)
  expect(cs.some((c) => c.kind === undefined && od(c, 'value'))).toBe(true)
  expect(cs.some((c) => c.kind === undefined && od(c, 'value') && c.title === true)).toBe(true)
  expect(cs.filter((c) => c.kind === 'date' && od(c, 'instant')).length).toBeGreaterThanOrEqual(2)
  expect(cs.some((c) => c.kind === 'date' && od(c, 'instant') && c.title === true)).toBe(true)
  expect(cs.filter((c) => c.kind === 'time' && od(c, 'value')).length).toBeGreaterThanOrEqual(2)
  expect(cs.some((c) => c.kind === 'time' && od(c, 'value') && c.title === true)).toBe(true)
})
