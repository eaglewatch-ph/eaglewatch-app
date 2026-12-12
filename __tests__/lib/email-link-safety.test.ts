import { describe, test, expect } from 'vitest'
import { nameTokens, nameSimilarity } from '@/lib/email-link-safety'

describe('nameTokens', () => {
  test('handles "Last, First M." (employees.full_name shape)', () => {
    expect(nameTokens('Digu, Zufono C.')).toEqual(['digu', 'zufono'])
  })

  test('handles "First Last" (profiles.full_name shape)', () => {
    expect(nameTokens('Zufono Digu')).toEqual(['digu', 'zufono'])
  })

  test('drops single-letter middle initials', () => {
    expect(nameTokens('Lefoce Jr, Gupuvo D.')).toEqual(['gupuvo', 'lefoce'])
  })

  test('drops generational suffixes (Jr, Sr, II, III)', () => {
    expect(nameTokens('Smith Jr, John A.')).toEqual(['john', 'smith'])
    expect(nameTokens('Smith Sr, John A.')).toEqual(['john', 'smith'])
    expect(nameTokens('Smith III, John A.')).toEqual(['john', 'smith'])
  })

  test('lowercases and trims punctuation', () => {
    expect(nameTokens('  GARCIA,  ENRIQUE M.  ')).toEqual(['enrique', 'garcia'])
  })

  test('empty / null input returns empty array', () => {
    expect(nameTokens('')).toEqual([])
    expect(nameTokens(null)).toEqual([])
    expect(nameTokens(undefined)).toEqual([])
  })
})

describe('nameSimilarity (Jaccard)', () => {
  test('exact match (same tokens) = 1.0', () => {
    expect(nameSimilarity('Digu, Zufono C.', 'Zufono Digu')).toBe(1)
  })

  test('no overlap = 0', () => {
    expect(nameSimilarity('Lefoce Jr, Gupuvo D.', 'Zufono Digu')).toBe(0)
  })

  test('partial overlap returns Jaccard fraction', () => {
    // tokens: {digu, zufono} vs {digu, zufono, miguel} → 2/3
    expect(nameSimilarity('Digu, Zufono C.', 'Zufono Miguel Digu'))
      .toBeCloseTo(2 / 3, 5)
  })

  test('one side empty returns 0', () => {
    expect(nameSimilarity('Digu, Zufono C.', '')).toBe(0)
    expect(nameSimilarity('', 'Zufono Digu')).toBe(0)
    expect(nameSimilarity(null, 'Zufono Digu')).toBe(0)
  })

  test('case- and punctuation-insensitive', () => {
    expect(nameSimilarity('DIGU, ZUFONO C.', 'zufono digu')).toBe(1)
  })
})
