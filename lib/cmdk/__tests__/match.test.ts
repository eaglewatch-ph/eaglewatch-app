import { describe, expect, it } from 'vitest'
import { commandMatches } from '../match'

const cmd = { label: 'Keyboard shortcuts' }

describe('commandMatches', () => {
  it('matches everything on empty or blank input', () => {
    expect(commandMatches(cmd, '')).toBe(true)
    expect(commandMatches(cmd, '   ')).toBe(true)
  })

  it('matches a case-insensitive label substring', () => {
    expect(commandMatches(cmd, 'keyboard')).toBe(true)
    expect(commandMatches(cmd, 'KEYBOARD')).toBe(true)
    expect(commandMatches(cmd, 'board sho')).toBe(true)
  })

  it('ignores leading and trailing spaces', () => {
    expect(commandMatches(cmd, '  shortcuts  ')).toBe(true)
  })

  it('rejects text that is not in the label', () => {
    expect(commandMatches(cmd, 'zzzz')).toBe(false)
    expect(commandMatches(cmd, 'movement')).toBe(false)
  })
})
