import { describe, expect, it } from 'vitest'
import { isNewTabClick } from './is-new-tab-click'
const base = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, button: 0 }
describe('isNewTabClick', () => {
  it('a plain primary click is not', () => expect(isNewTabClick(base)).toBe(false))
  it.each(['metaKey', 'ctrlKey', 'shiftKey', 'altKey'] as const)('%s opens elsewhere', (k) => expect(isNewTabClick({ ...base, [k]: true })).toBe(true))
  it('a middle/secondary button opens elsewhere', () => { expect(isNewTabClick({ ...base, button: 1 })).toBe(true); expect(isNewTabClick({ ...base, button: 2 })).toBe(true) })
})
