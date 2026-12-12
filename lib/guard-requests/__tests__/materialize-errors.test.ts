import { describe, expect, it } from 'vitest'
import { materializeErrorMessage } from '../materialize-errors'

// 3b-1 B8: materialize_one_request raises EWT02 (MESSAGE "Cannot materialize a transfer request: the target store <name> closed on <date>. ...",
// DETAIL = JSON {"detachment_id","detachment_name","end_date"}). The UI sentence is built from the parsed DETAIL, never from the raw message.

const detail = (o: Record<string, unknown>) => JSON.stringify({ detachment_id: 'd1', detachment_name: 'Alpha Mall', end_date: '2026-11-01', ...o })
const RAW = 'Cannot materialize a transfer request: the target store Alpha Mall closed on 2026-11-01. secret internal wording'

describe('materializeErrorMessage', () => {
  it('EWT02 with a parsed DETAIL: the fixed sentence naming the store and the date', () => {
    expect(materializeErrorMessage({ code: 'EWT02', message: RAW, details: detail({}) }))
      .toBe("Alpha Mall, which closed on November 1, 2026, can't take this guard. Cancel this request and file a new transfer to an open store.")
  })

  it('never carries the raw database message', () => {
    expect(materializeErrorMessage({ code: 'EWT02', message: RAW, details: detail({}) })).not.toContain('secret internal wording')
    expect(materializeErrorMessage({ code: 'EWT02', message: RAW, details: 'not json' })).not.toContain('secret internal wording')
    expect(materializeErrorMessage({ code: 'EWT02', message: RAW })).not.toContain('secret internal wording')
  })

  it('a missing date or name still reads well; an unparseable DETAIL gets the generic fixed sentence', () => {
    expect(materializeErrorMessage({ code: 'EWT02', details: detail({ end_date: null }) }))
      .toBe("Alpha Mall, which is closed, can't take this guard. Cancel this request and file a new transfer to an open store.")
    expect(materializeErrorMessage({ code: 'EWT02', details: detail({ detachment_name: null }) }))
      .toBe("That store, which closed on November 1, 2026, can't take this guard. Cancel this request and file a new transfer to an open store.")
    for (const details of [undefined, null, '', 'nope', '[1]', '{"detachment_name":5}']) {
      expect(materializeErrorMessage({ code: 'EWT02', details }))
        .toBe("The store this transfer was approved for has closed, so it can't take this guard. Cancel this request and file a new transfer to an open store.")
    }
  })

  it('EWT03 (the request changed while the call waited): the fixed sentence, never the database text', () => {
    const r = materializeErrorMessage({ code: 'EWT03', message: 'Cannot materialize request 1234: it changed while waiting (status cancelled, materialized false)' })
    expect(r).toBe('This request changed while it was being processed — it was cancelled, returned to Pending or already started. Reload to see its current state.')
    expect(r).not.toContain('1234')
  })

  it('EWT04 (the target store was busy): the owner-approved store sentence, never the database text', () => {
    const r = materializeErrorMessage({ code: 'EWT04', message: 'Cannot materialize request 1234: the target store 5678 is busy' })
    expect(r).toBe("This store's record is being updated by another change — nothing was saved. Try again in a minute.")
    expect(r).not.toContain('5678')
  })

  it('EWT06 (start date not reached): the app\'s early-post sentence from the parsed DETAIL, both dates', () => {
    expect(materializeErrorMessage({ code: 'EWT06', message: 'Cannot materialize this request before its start date', details: '{"start_date" : "2026-12-05", "today" : "2026-12-04"}' }))
      .toBe("Can't start this request before its start date (2026-12-05); today is 2026-12-04")
  })

  it('EWT06 with a missing, malformed or non-date DETAIL: the fixed fallback, never the database text or a raw value', () => {
    const fallback = "Can't start this request before its start date."
    for (const details of [undefined, null, '', 'nope', '[1]', '{"start_date":"2026-12-05"}', '{"start_date":"tomorrow","today":"2026-12-04"}', '{"start_date":"2026-12-05","today":5}', '{"start_date":"2026-12-05<b>","today":"2026-12-04"}']) {
      expect(materializeErrorMessage({ code: 'EWT06', message: 'secret internal wording', details })).toBe(fallback)
    }
  })

  it('any other error is not this mapper\'s: null (the caller keeps its own handling)', () => {
    expect(materializeErrorMessage({ code: 'EWT01', message: 'x' })).toBeNull()
    expect(materializeErrorMessage({ code: 'P0001', message: 'x' })).toBeNull()
    expect(materializeErrorMessage(null)).toBeNull()
    expect(materializeErrorMessage({})).toBeNull()
  })
})
