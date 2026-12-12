import { describe, it, expect } from 'vitest'
import { brandForPsName } from '../ps-brands'

/** All 61 live Planet Sports detachment names (DB, 2026-07-02) → expected brand.
 *  This is the acceptance fixture from spec §4.4. */
const LIVE_NAMES: Array<[name: string, brand: string]> = [
  ['Abercrombie & Fitch - Mall of Asia', 'Abercrombie & Fitch'],
  ['Converse Tacloban', 'Converse'],
  ['Foot Locker Ayala Capitol Bacolod', 'Foot Locker'],
  ['Foot Locker Ayala Manila Bay', 'Foot Locker'],
  ['Foot Locker Cebu', 'Foot Locker'],
  ['Foot Locker Eastwood', 'Foot Locker'],
  ['Foot Locker Estancia', 'Foot Locker'],
  ['Foot Locker Festival Mall Alabang', 'Foot Locker'],
  ['Foot Locker Festive Walk Iloilo', 'Foot Locker'],
  ['Foot Locker Gateway 2', 'Foot Locker'],
  ['Foot Locker Glorietta Makati', 'Foot Locker'],
  ['Foot Locker Greenhills', 'Foot Locker'],
  ['Foot Locker Newport Mall Pasay', 'Foot Locker'],
  ['Foot Locker Opus Mall', 'Foot Locker'],
  ['Foot Locker Powerplant Mall', 'Foot Locker'],
  ['Foot Locker Trinoma', 'Foot Locker'],
  ['Foot Locker UP Town Katipunan', 'Foot Locker'],
  ['Foot Locker Uptown Mall BGC', 'Foot Locker'],
  ['Foot Locker Veranza Gen. San.', 'Foot Locker'],
  ['Foot Locker Vermosa Imus Cavite', 'Foot Locker'],
  ['Footlocker Robinsons Place Manila', 'Foot Locker'],
  ['Footlocker SM Iloilo', 'Foot Locker'],
  ['Footwear Xpress Tacloban', 'Footwear Xpress'],
  ['Hollister - Mall of Asia', 'Hollister'],
  ['Mactan Newtown', 'Other'],
  ['New Balance Tacloban', 'New Balance'],
  ['Planet Sports Antipolo', 'Planet Sports'],
  ['Planet Sports Asia Greenhills', 'Planet Sports'],
  ['Planet Sports Ayala Cebu', 'Planet Sports'],
  ['Planet Sports Ayala Feliz', 'Planet Sports'],
  ['Planet Sports Central Bloc Cebu', 'Planet Sports'],
  ['Planet Sports Cotabato (KCC Mall)', 'Planet Sports'],
  ['Planet Sports Dumaguete', 'Planet Sports'],
  ['Planet Sports Fairview', 'Planet Sports'],
  ['Planet Sports Festival Mall Alabang', 'Planet Sports'],
  ['Planet Sports Festive Walk Iloilo', 'Planet Sports'],
  ['Planet Sports Fisher Mall', 'Planet Sports'],
  ['Planet Sports Galleria Cebu', 'Planet Sports'],
  ['Planet Sports Gateway 2', 'Planet Sports'],
  ['Planet Sports Harbor Point Subic', 'Planet Sports'],
  ['Planet Sports Lima Batangas', 'Planet Sports'],
  ['Planet Sports Lucky China Town', 'Planet Sports'],
  ['Planet Sports Mactan Outlet', 'Planet Sports'],
  ['Planet Sports Store 173', 'Planet Sports'],
  ['Planet Sports Nuvali', 'Planet Sports'],
  ['Planet Sports One Ayala Makati', 'Planet Sports'],
  ['Planet Sports Outlet CDO', 'Planet Sports'],
  ['Planet Sports Pavia Iloilo', 'Planet Sports'],
  ['Planet Sports Robinsons Plaza Tuguegarao', 'Planet Sports'],
  ['Planet Sports Tagum City', 'Planet Sports'],
  ['Planet Sports Trinoma', 'Planet Sports'],
  ['Planet Sports Veranza Gen San', 'Planet Sports'],
  ['PS Circuit Makati', 'Planet Sports'],
  ['Robinsons Place Planet Sports Tacloban', 'Planet Sports'],
  ['Skechers North Abucay Tacloban', 'Skechers'],
  ['Skechers Tacloban', 'Skechers'],
  ['Sports Direct Store 260', 'Sports Direct'],
  ['Sports Direct Festival Mall Alabang', 'Sports Direct'],
  ['Sports Warehouse Acienda Mall', 'Sports Warehouse'],
  ['Sports Warehouse Malolos', 'Sports Warehouse'],
  ['Sports Warehouse Robinsons Metro East', 'Sports Warehouse'],
]

describe('brandForPsName', () => {
  it('classifies every one of the 61 live names correctly', () => {
    for (const [name, brand] of LIVE_NAMES) {
      expect(brandForPsName(name), name).toBe(brand)
    }
  })

  it('matches the live brand distribution (28 PS / 20 FL / 3 SW / 2 SK / 2 SD / 5 singles / 1 Other = 61)', () => {
    const counts = new Map<string, number>()
    for (const [name] of LIVE_NAMES) {
      const b = brandForPsName(name)
      counts.set(b, (counts.get(b) ?? 0) + 1)
    }
    expect(Object.fromEntries(counts)).toEqual({
      'Abercrombie & Fitch': 1,
      Converse: 1,
      'Foot Locker': 20,
      'Footwear Xpress': 1,
      Hollister: 1,
      Other: 1,
      'New Balance': 1,
      'Planet Sports': 28,
      Skechers: 2,
      'Sports Direct': 2,
      'Sports Warehouse': 3,
    })
    expect(LIVE_NAMES).toHaveLength(61)
  })

  it('normalizes case and repeated whitespace', () => {
    expect(brandForPsName('FOOTLOCKER   SM  Somewhere')).toBe('Foot Locker')
    expect(brandForPsName('planet   sports  Anywhere')).toBe('Planet Sports')
  })

  it('applies the "PS " prefix rule only at the start of the name', () => {
    expect(brandForPsName('PS Circuit Makati')).toBe('Planet Sports')
    // "ps " appears mid-string ("to[ps ]upermarket") but not at the start —
    // must NOT match; guards against loosening startsWith('ps ') to includes.
    expect(brandForPsName('Tops Supermarket')).toBe('Other')
    expect(brandForPsName('Opus Store')).toBe('Other') // contains no "ps " at all
  })

  it('falls back to Other for unmatched names', () => {
    expect(brandForPsName('Mactan Newtown')).toBe('Other')
    expect(brandForPsName('')).toBe('Other')
  })
})
