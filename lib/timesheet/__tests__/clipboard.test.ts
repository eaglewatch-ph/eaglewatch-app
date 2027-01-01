// The copy press: the hours reach the clipboard only when the server said yes to it, and a browser that allows no wait between press and
// copy (Safari) must still get them.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyFromServer } from '../clipboard'

/** A clipboard that stores only when the promise it was handed resolves, and refuses with its own error as a browser does. */
let held = ''
const write = vi.fn(async ([item]: { data: Record<string, Promise<Blob>> }[]) => {
  const blob = await item.data['text/plain'].catch(() => { throw new Error('DataError') })
  held = await blob.text()
})

beforeEach(() => {
  held = 'what was there before'
  write.mockClear()
  vi.stubGlobal('ClipboardItem', class { constructor(public data: Record<string, Promise<Blob>>) {} })
  vi.stubGlobal('navigator', { clipboard: { write } })
})
afterEach(() => vi.unstubAllGlobals())

describe('copyFromServer', () => {
  it('starts the write inside the press, before the server has answered', async () => {
    let answer!: (text: string) => void
    const copying = copyFromServer(() => new Promise<string>((resolve) => { answer = resolve }))
    expect(write).toHaveBeenCalledTimes(1)
    answer('12\t\t')
    await copying
    expect(held).toBe('12\t\t')
  })

  it.each([
    ['the server says no', 'This store changed since you opened this box.'],
    ['the answer is lost', 'no connection'],
  ])('leaves the clipboard as it was, and says why, when %s', async (_name, why) => {
    await expect(copyFromServer(async () => { throw new Error(why) })).rejects.toThrow(why)
    expect(held).toBe('what was there before')
  })

  it('does not report a copy the clipboard turned down', async () => {
    write.mockRejectedValueOnce(new Error('not allowed'))
    await expect(copyFromServer(async () => '12')).rejects.toThrow('not allowed')
    expect(held).toBe('what was there before')
  })

  it('without ClipboardItem writes the text only after the answer, and nothing on a no', async () => {
    const writeText = vi.fn(async (text: string) => { held = text })
    vi.stubGlobal('ClipboardItem', undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    await expect(copyFromServer(async () => { throw new Error('no') })).rejects.toThrow('no')
    expect(writeText).not.toHaveBeenCalled()
    await copyFromServer(async () => '10')
    expect(held).toBe('10')
  })
})
