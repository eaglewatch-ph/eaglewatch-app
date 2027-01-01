import { describe, expect, it, vi } from 'vitest'
import { canonicalAmount, sumAmounts } from '../amount'
import { buildOrderLines } from '../lines'
import { factLine, factSite } from './order-fixtures'

const noStandard = () => null

// One case per merge rule: each would print a wrong sheet (an amount twice, a lost site, a wrong figure).
describe('buildOrderLines', () => {
  it('prints the same amount recorded on two sites once', () => {
    const built = buildOrderLines([
      factSite('a', [factLine('a', 'e1', { recorded: '1500.00', positionSince: '2025-06-01' })]),
      factSite('b', [factLine('b', 'e1', { recorded: '1500.00', positionSince: '2025-03-01' })]),
    ], noStandard)
    expect(built.printed).toEqual([expect.objectContaining({ amount: '1500.00', siteName: null, positionSince: '2025-03-01' })])
    expect(built.sites.map((s) => s.lines.map((l) => l.printNo))).toEqual([[1], [1]])
    expect(sumAmounts(built.printed)).toBe('1500.00')
  })

  it('does not split or add to the line for a site with nothing recorded', () => {
    const standard = vi.fn(() => '900.00')
    const built = buildOrderLines([
      factSite('a', [factLine('a', 'e1')]),
      factSite('b', [factLine('b', 'e1', { recorded: '1500.00' })]),
    ], standard)
    expect(built.printed).toEqual([expect.objectContaining({ amount: '1500.00', source: 'recorded', siteName: null })])
    expect(standard).not.toHaveBeenCalled()
  })

  it('gives one line per site, with the site, when the recorded amounts differ', () => {
    const built = buildOrderLines([
      factSite('a', [factLine('a', 'e1', { recorded: '1500.00' })]),
      factSite('b', [factLine('b', 'e1', { recorded: '2000.00' })]),
    ], noStandard)
    expect(built.printed.map((l) => [l.siteName, l.amount])).toEqual([['Site a', '1500.00'], ['Site b', '2000.00']])
  })

  it.each([
    ['position', { position: 'Assistant Detachment Commander', label: 'ADC' }, [['Site b', '1500.00'], ['Site a', null]]],
    ['shift', { shift: 'NS' }, [['Site a', '1500.00'], ['Site b', null]]],
    ['wording', { label: 'T1 - DS' }, [['Site a', '1500.00'], ['Site b', null]]],
  ] as const)('gives one line per site when the %s differs, with the same amount once', (_, over, expected) => {
    const built = buildOrderLines([
      factSite('a', [factLine('a', 'e1', { recorded: '1500.00' })]),
      factSite('b', [factLine('b', 'e1', { recorded: '1500.00', ...over })]),
    ], noStandard)
    expect(built.printed.map((l) => [l.siteName, l.amount])).toEqual(expect.arrayContaining(expected.map((e) => [...e])))
    expect(built.printed).toHaveLength(2)
    expect(sumAmounts(built.printed)).toBe('1500.00')
  })

  it('prints the standard once when nothing is recorded, on the highest position', () => {
    const standard = vi.fn(() => '2500.00')
    const built = buildOrderLines([
      factSite('a', [factLine('a', 'e1')]),
      factSite('b', [factLine('b', 'e1', { position: 'Detachment Commander', label: 'DC' })]),
    ], standard)
    expect(standard).toHaveBeenCalledWith(['a', 'b'], 'e1')
    expect(built.printed.map((l) => [l.label, l.amount, l.source])).toEqual([['DC', '2500.00', 'standard'], ['SPV', null, 'none']])
  })
})

// A second reading of an amount would print one figure and compare another.
describe('canonicalAmount', () => {
  it.each([
    ['2,000', '2000.00'], ['₱ 8,700.5', '8700.50'], [1500, '1500.00'], [0, '0.00'], ['0', '0.00'],
    ['Pro-Rated', 'Pro-Rated'], ['  Pro-Rated ', 'Pro-Rated'], ['', null], ['   ', null], [null, null],
  ])('%j → %j', (raw, expected) => {
    expect(canonicalAmount(raw)).toBe(expected)
  })
})
