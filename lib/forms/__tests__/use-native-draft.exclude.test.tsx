import { describe, it, expect, beforeEach } from 'vitest'
import { render } from '@testing-library/react'
import { useRef } from 'react'
import { useNativeDraft } from '../use-native-draft'
import { writeDraft } from '../draft-storage'

function F() {
  const ref = useRef<HTMLFormElement>(null)
  useNativeDraft(ref, { storageKey: 'k', exclude: ['what_text'] })
  return (<form ref={ref}><textarea name="what_text" defaultValue="server" /><textarea name="reviewer_notes" defaultValue="" /></form>)
}
beforeEach(() => localStorage.clear())

describe('useNativeDraft restore', () => {
  it('never restores an excluded field, even from an older draft that contains it', () => {
    writeDraft('k', { what_text: 'legacy draft', reviewer_notes: 'kept' }, Date.now())
    render(<F />)
    expect(document.querySelector<HTMLTextAreaElement>('textarea[name="what_text"]')!.value).toBe('server')
    expect(document.querySelector<HTMLTextAreaElement>('textarea[name="reviewer_notes"]')!.value).toBe('kept')
  })
})
