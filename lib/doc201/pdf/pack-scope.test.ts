import { describe, it, expect } from 'vitest'
import {
  parseMinGuardsParam, splitPackDetachments, packScopeLine,
  DEFAULT_MIN_GUARDS, PACK_MIN_GUARDS_PRESETS,
} from './pack-scope'

const det = (name: string, guards: number) => ({ detachmentName: name, counts: { guards } })

describe('parseMinGuardsParam', () => {
  it('defaults to 1 — every site — for absent or nonsense input', () => {
    expect(DEFAULT_MIN_GUARDS).toBe(1)
    for (const raw of [null, undefined, '', '  ', 'abc', '0', '-4', 'NaN', '1e9999']) {
      expect(parseMinGuardsParam(raw)).toBe(1)
    }
  })

  it('accepts a positive integer', () => {
    expect(parseMinGuardsParam('5')).toBe(5)
    expect(parseMinGuardsParam(' 10 ')).toBe(10)
  })

  it('floors a decimal rather than rejecting it', () => {
    expect(parseMinGuardsParam('5.9')).toBe(5)
  })

  it('rejects scientific notation rather than parsing it as a huge threshold', () => {
    // parseFloat would read '1e3' as a finite 1000 and let it sail past the
    // isFinite guard — the opposite of "unparseable degrades to the
    // default". This is what actually pins the parseInt fix; '1e9999'
    // stays green either way (Infinity fails isFinite under either parser).
    expect(parseMinGuardsParam('1e3')).toBe(1)
  })
})

describe('splitPackDetachments', () => {
  const dets = [det('Big', 40), det('Mid', 5), det('Small', 2), det('Tiny', 1)]

  it('prints everything at the default threshold', () => {
    const { printed, listedOnly } = splitPackDetachments(dets, 1)
    expect(printed).toHaveLength(4)
    expect(listedOnly).toHaveLength(0)
  })

  it('splits on >= the threshold, keeping input order in both halves', () => {
    const { printed, listedOnly } = splitPackDetachments(dets, 5)
    expect(printed.map((e) => e.detachment.detachmentName)).toEqual(['Big', 'Mid'])
    expect(listedOnly.map((d) => d.detachmentName)).toEqual(['Small', 'Tiny'])
    // Both qualifying sites sit at the front of `dets` here, so their rank
    // and their position within `printed` happen to coincide — see the
    // dedicated test below for the case that actually tells them apart.
    expect(printed.map((e) => e.rank)).toEqual([1, 2])
  })

  it('carries the ORIGINAL position as rank, not the position within the printed subset', () => {
    // The rank must survive scoping unchanged. If it were subset-relative
    // (1..n of whatever got a page) rather than the true position in the
    // full list, a body page's heading and the cover index's numbering would
    // disagree the moment the qualifying sites are not the front of the
    // list — which the fixture above can never catch, because in it they are.
    const shuffled = [det('Small', 2), det('Big', 40), det('Tiny', 1), det('Mid', 5)]
    const { printed } = splitPackDetachments(shuffled, 5)
    expect(printed.map((e) => e.detachment.detachmentName)).toEqual(['Big', 'Mid'])
    expect(printed.map((e) => e.rank)).toEqual([2, 4])
  })

  it('never drops a detachment — the two halves always reconstitute the input', () => {
    // The property that matters: scoping changes which sites get a PAGE, never
    // which sites the operator is told about. A site that vanished from both
    // halves would silently stop being chased. It's not enough to check the
    // counts sum correctly — that would still pass if a name were duplicated
    // into both halves while another vanished — so also check the halves
    // concatenate back to a permutation of the input, and that no name
    // appears in both.
    for (const min of [1, 2, 3, 5, 10, 999]) {
      const { printed, listedOnly } = splitPackDetachments(dets, min)
      expect(printed.length + listedOnly.length).toBe(dets.length)

      const printedNames = printed.map((e) => e.detachment.detachmentName)
      const listedOnlyNames = listedOnly.map((d) => d.detachmentName)
      const combined = [...printedNames, ...listedOnlyNames]
      expect(combined.sort()).toEqual(dets.map((d) => d.detachmentName).sort())

      const overlap = printedNames.filter((n) => listedOnlyNames.includes(n))
      expect(overlap).toEqual([])
    }
  })
})

describe('packScopeLine', () => {
  it('says nothing when the pack is unscoped', () => {
    expect(packScopeLine(244, 244, 1)).toBeNull()
  })

  it('names the threshold and both counts when scoped', () => {
    const line = packScopeLine(65, 244, 5)
    expect(line).toContain('5 or more')
    expect(line).toContain('65 of 244')
    expect(line).toContain('179')
  })

  it('includes the threshold value with its unit in the sentence', () => {
    expect(packScopeLine(200, 244, 2)).toContain('2 or more guards')
  })

  it('uses singular English when exactly one site is listed-only', () => {
    // The unconditionally-plural template read "The other 1 are listed
    // below" at this boundary — neither other test exercises remainder===1,
    // so this is the one that actually pins the agreement fix.
    const line = packScopeLine(243, 244, 5)
    expect(line).toContain('The other 1 is listed below')
    expect(line).not.toContain('1 are')
  })
})

describe('PACK_MIN_GUARDS_PRESETS', () => {
  it('leads with the unscoped default', () => {
    expect(PACK_MIN_GUARDS_PRESETS[0]).toBe(DEFAULT_MIN_GUARDS)
  })
})
