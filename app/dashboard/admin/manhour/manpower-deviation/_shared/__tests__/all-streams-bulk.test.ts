import { describe, expect, it } from 'vitest'
import { settleAllStreamsBulk } from '../all-streams-bulk'

// The bulk review actions no longer revalidatePath, so the dashboard refreshes
// whenever ANY stream that actually ran succeeded. `ran` = rows sent per stream.

describe('settleAllStreamsBulk', () => {
  it('all streams ran and succeeded: refresh, no error', () => {
    expect(settleAllStreamsBulk([{}, {}, {}], [2, 1, 3])).toEqual({ error: null, refresh: true })
  })

  it('one ran ok + one errored: refresh AND surface the error (partial success)', () => {
    expect(settleAllStreamsBulk([{}, { error: 'nope' }, {}], [2, 1, 0]))
      .toEqual({ error: 'nope', refresh: true })
  })

  it('only the errored stream ran (others resolved {} without running): no refresh', () => {
    expect(settleAllStreamsBulk([{}, { error: 'nope' }, {}], [0, 4, 0]))
      .toEqual({ error: 'nope', refresh: false })
  })

  it('every stream that ran errored: no refresh', () => {
    expect(settleAllStreamsBulk([{ error: 'a' }, { error: 'b' }, {}], [1, 1, 0]))
      .toEqual({ error: 'a', refresh: false })
  })

  it('nothing ran: no refresh, no error', () => {
    expect(settleAllStreamsBulk([{}, {}, {}], [0, 0, 0])).toEqual({ error: null, refresh: false })
  })

  it('a stale refusal (rows someone else already decided) refreshes even when it is the only stream that ran', () => {
    expect(settleAllStreamsBulk([{}, { error: 'gone', stale: true }, {}], [0, 4, 0]))
      .toEqual({ error: 'gone', refresh: true })
  })

  it('a stale refusal on a stream that did not run does not refresh', () => {
    expect(settleAllStreamsBulk([{ error: 'x', stale: true }, {}, {}], [0, 0, 0]))
      .toEqual({ error: 'x', refresh: false })
  })
})
