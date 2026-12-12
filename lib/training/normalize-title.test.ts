import { it, expect } from 'vitest'
import { normalizeTitle } from './normalize-title'

it.each([['  Fire  Safety ', 'fire safety'], ['FIRE\tsafety', 'fire safety'], ['', '']])('%j → %j', (a, b) => expect(normalizeTitle(a)).toBe(b))
