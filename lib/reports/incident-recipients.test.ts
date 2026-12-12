import { describe, it, expect } from 'vitest'
import {
  assembleIncidentRecipients,
  buildIncidentRecipients,
  hasClientAudience,
  isLikelyValidEmail,
  normalizeRecipientPrefs,
  parseEmailList,
  type AutoRecipientGroup,
} from './incident-recipients'

const g = (
  key: AutoRecipientGroup['key'],
  emails: (string | null | undefined)[],
  include = true,
  channel: 'to' | 'cc' = 'to',
): AutoRecipientGroup => ({ key, emails, include, channel })

describe('parseEmailList', () => {
  it('splits on comma/semicolon/newline and trims', () => {
    expect(parseEmailList('a@x.com, b@x.com;c@x.com\nd@x.com')).toEqual([
      'a@x.com', 'b@x.com', 'c@x.com', 'd@x.com',
    ])
  })
  it('empty/null → []', () => {
    expect(parseEmailList('')).toEqual([])
    expect(parseEmailList(null)).toEqual([])
    expect(parseEmailList(undefined)).toEqual([])
  })
  it('squashes blank entries from consecutive separators', () => {
    expect(parseEmailList('a@x.com,, ,')).toEqual(['a@x.com'])
  })
})

describe('isLikelyValidEmail', () => {
  it('accepts a normal address', () => expect(isLikelyValidEmail('a@b.com')).toBe(true))
  it('rejects empty/null/undefined', () => {
    expect(isLikelyValidEmail('')).toBe(false)
    expect(isLikelyValidEmail(null)).toBe(false)
    expect(isLikelyValidEmail(undefined)).toBe(false)
  })
  it('rejects missing @', () => expect(isLikelyValidEmail('ab.com')).toBe(false))
  it('rejects double @', () => expect(isLikelyValidEmail('a@@b.com')).toBe(false))
  it('rejects whitespace', () => {
    expect(isLikelyValidEmail('a @b.com')).toBe(false)
    expect(isLikelyValidEmail('a@b.com ')).toBe(false)
  })
  it('rejects empty local or domain-without-dot', () => {
    expect(isLikelyValidEmail('@b.com')).toBe(false)
    expect(isLikelyValidEmail('a@bcom')).toBe(false)
    expect(isLikelyValidEmail('a@.com')).toBe(false)
    expect(isLikelyValidEmail('a@b.')).toBe(false)
  })
})

describe('buildIncidentRecipients v2', () => {
  it('manual To only, no groups', () => {
    expect(buildIncidentRecipients({ toRaw: 'a@x.com' })).toEqual({ to: ['a@x.com'], cc: [], bcc: [] })
  })

  it('empty everything yields empty To (no implicit ops mailbox)', () => {
    expect(buildIncidentRecipients({})).toEqual({ to: [], cc: [], bcc: [] })
  })

  it('folds included to-groups in order sa_ops, client_recipients, detachment_email', () => {
    const r = buildIncidentRecipients({
      toRaw: 'manual@x.com',
      autoGroups: [
        g('detachment_email', ['det@x.com']),
        g('client_recipients', ['client@x.com']),
        g('sa_ops', ['sa@x.com', 'ops@x.com']),
      ],
    })
    expect(r.to).toEqual(['manual@x.com', 'sa@x.com', 'ops@x.com', 'client@x.com', 'det@x.com'])
  })

  it('excluded group is dropped', () => {
    const r = buildIncidentRecipients({
      autoGroups: [g('sa_ops', ['ops@x.com']), g('detachment_email', ['det@x.com'], false)],
    })
    expect(r.to).toEqual(['ops@x.com'])
  })

  it('routes a group to CC (and dedups against To)', () => {
    const r = buildIncidentRecipients({
      toRaw: 'a@x.com',
      autoGroups: [g('client_recipients', ['client@x.com'], true, 'cc')],
    })
    expect(r.to).toEqual(['a@x.com'])
    expect(r.cc).toEqual(['client@x.com'])
  })

  it('drops invalid auto addresses from the send', () => {
    const r = buildIncidentRecipients({
      autoGroups: [g('sa_ops', ['ok@x.com', 'bad@@x.com', '   ', 'nope'])],
    })
    expect(r.to).toEqual(['ok@x.com'])
  })

  it('dedups manual + auto case-insensitively, first spelling wins', () => {
    const r = buildIncidentRecipients({
      toRaw: 'Dup@X.com',
      autoGroups: [g('sa_ops', ['dup@x.com', 'new@x.com'])],
    })
    expect(r.to).toEqual(['Dup@X.com', 'new@x.com'])
  })

  it('To wins over CC when same address in both', () => {
    const r = buildIncidentRecipients({
      toRaw: 'shared@x.com',
      ccRaw: 'shared@x.com',
      autoGroups: [g('client_recipients', ['shared@x.com'], true, 'cc')],
    })
    expect(r.to).toEqual(['shared@x.com'])
    expect(r.cc).toEqual([])
  })

  it('BCC minus To/CC', () => {
    const r = buildIncidentRecipients({
      toRaw: 'a@x.com', ccRaw: 'b@x.com', bccRaw: 'a@x.com, c@x.com',
    })
    expect(r.bcc).toEqual(['c@x.com'])
  })
})

describe('assembleIncidentRecipients', () => {
  it('folds all five auto groups with defaults (client_cc/client_bcc fixed to cc/bcc) in FOLD_ORDER', () => {
    const r = assembleIncidentRecipients({
      submitterEmail: 'sa@x.ph',
      alwaysToEmails: ['ops@x.ph'],
      clientEmails: ['client@y.ph'],
      detachmentEmail: 'site@z.ph',
    })
    expect(r.to).toEqual(['sa@x.ph', 'ops@x.ph', 'client@y.ph', 'site@z.ph'])
    expect(r.cc).toEqual([])
    const d = { include: true, channel: 'to' as const }
    expect(r.groupPrefs).toEqual({
      sa_ops: d,
      client_recipients: d,
      client_cc: { include: true, channel: 'cc' },
      client_bcc: { include: true, channel: 'bcc' },
      detachment_email: d,
    })
  })
  it('honors group include/channel overrides and manual raw lists', () => {
    const r = assembleIncidentRecipients({
      submitterEmail: null,
      alwaysToEmails: ['ops@x.ph'],
      clientEmails: ['client@y.ph'],
      detachmentEmail: null,
      toRaw: 'manual@x.ph',
      groups: { client_recipients: { channel: 'cc' }, sa_ops: { include: false } },
    })
    expect(r.to).toEqual(['manual@x.ph'])
    expect(r.cc).toEqual(['client@y.ph'])
    expect(r.groupPrefs).toEqual({
      sa_ops: { include: false, channel: 'to' },
      client_recipients: { include: true, channel: 'cc' },
      client_cc: { include: true, channel: 'cc' },
      client_bcc: { include: true, channel: 'bcc' },
      detachment_email: { include: true, channel: 'to' },
    })
  })
})

describe('normalizeRecipientPrefs', () => {
  it('defaults every group to include:true, channel to (or its fixed channel) on empty/garbage', () => {
    const d = { include: true, channel: 'to' as const }
    const full = {
      detachment_email: d,
      client_recipients: d,
      sa_ops: d,
      client_cc: { include: true, channel: 'cc' as const },
      client_bcc: { include: true, channel: 'bcc' as const },
    }
    expect(normalizeRecipientPrefs({})).toEqual(full)
    expect(normalizeRecipientPrefs(null)).toEqual(full)
    expect(normalizeRecipientPrefs('garbage')).toEqual(full)
    expect(normalizeRecipientPrefs([1, 2, 3])).toEqual(full)
  })
  it('honors stored values and coerces bad channel/include', () => {
    const r = normalizeRecipientPrefs({
      detachment_email: { include: false, channel: 'cc' },
      client_recipients: { include: true, channel: 'bogus' },
      sa_ops: { include: 'yes' },
    })
    expect(r.detachment_email).toEqual({ include: false, channel: 'cc' })
    expect(r.client_recipients).toEqual({ include: true, channel: 'to' }) // bad channel → to
    expect(r.sa_ops).toEqual({ include: true, channel: 'to' })            // truthy non-bool include → true
  })
})

describe('hasClientAudience', () => {
  it('is true when a client address is in To', () => {
    expect(hasClientAudience(['client@acme.com'], ['ops@ew.ph', 'client@acme.com'], [])).toBe(true)
  })

  it('is true when a client address is in CC', () => {
    expect(hasClientAudience(['client@acme.com'], ['ops@ew.ph'], ['client@acme.com'])).toBe(true)
  })

  it('is false when the client group resolved to nobody', () => {
    expect(hasClientAudience([], ['ops@ew.ph'], [])).toBe(false)
  })

  it('is false when the client group was toggled off, so its addresses never landed', () => {
    expect(hasClientAudience(['client@acme.com'], ['ops@ew.ph'], ['sup@ew.ph'])).toBe(false)
  })

  it('matches case-insensitively (the fold preserves first-seen spelling)', () => {
    expect(hasClientAudience(['Client@Acme.com'], ['client@acme.com'], [])).toBe(true)
  })

  it('is true when a client address arrived via the manual To box', () => {
    // The group can be off yet the sender typed the client in by hand — they
    // still cannot open the authed page, so they still need the share link.
    expect(hasClientAudience(['client@acme.com'], ['client@acme.com'], [])).toBe(true)
  })
})

describe('hasClientAudience — BCC', () => {
  it('is true when a client contact was typed into BCC by hand', () => {
    // The auto-fold can only route a group to To/CC, but a hand-typed BCC
    // recipient still receives the email and still has no app account.
    expect(hasClientAudience(['client@acme.com'], ['ops@ew.ph'], [], ['client@acme.com'])).toBe(true)
  })

  it('still ignores non-client addresses in BCC', () => {
    expect(hasClientAudience(['client@acme.com'], ['ops@ew.ph'], [], ['boss@ew.ph'])).toBe(false)
  })
})

describe('client CC / BCC groups', () => {
  it('folds client_cc into CC and client_bcc into BCC', () => {
    const r = buildIncidentRecipients({
      toRaw: 'primary@site.com',
      autoGroups: [
        { key: 'client_cc', emails: ['regional@client.com'], include: true, channel: 'cc' },
        { key: 'client_bcc', emails: ['archive@client.com'], include: true, channel: 'bcc' },
      ],
    })
    expect(r.to).toEqual(['primary@site.com'])
    expect(r.cc).toEqual(['regional@client.com'])
    expect(r.bcc).toEqual(['archive@client.com'])
  })

  // THE PRIVACY GUARD. A BCC address is hidden from the other recipients by
  // design; routing it to To/CC would expose it with no error and no audit
  // signal. FIXED_CHANNEL must override whatever channel the caller passes.
  it('ignores a caller-supplied channel for the fixed-channel groups', () => {
    const r = buildIncidentRecipients({
      autoGroups: [
        { key: 'client_cc', emails: ['regional@client.com'], include: true, channel: 'to' },
        { key: 'client_bcc', emails: ['archive@client.com'], include: true, channel: 'to' },
      ],
    })
    expect(r.to).toEqual([])
    expect(r.cc).toEqual(['regional@client.com'])
    expect(r.bcc).toEqual(['archive@client.com'])
  })

  it('an excluded client_bcc group sends to nobody', () => {
    const r = buildIncidentRecipients({
      toRaw: 'primary@site.com',
      autoGroups: [
        { key: 'client_bcc', emails: ['archive@client.com'], include: false, channel: 'bcc' },
      ],
    })
    expect(r.bcc).toEqual([])
  })

  it('drops invalid client CC/BCC addresses from the send', () => {
    const r = buildIncidentRecipients({
      autoGroups: [
        { key: 'client_cc', emails: ['not-an-email', 'ok@client.com'], include: true, channel: 'cc' },
        { key: 'client_bcc', emails: ['also bad@x'], include: true, channel: 'bcc' },
      ],
    })
    expect(r.cc).toEqual(['ok@client.com'])
    expect(r.bcc).toEqual([])
  })

  // To wins over CC; To and CC win over BCC — the existing subtraction order
  // must still hold now that groups can land in BCC.
  it('an address on both the To list and the BCC list appears only in To', () => {
    const r = buildIncidentRecipients({
      autoGroups: [
        { key: 'client_recipients', emails: ['boss@client.com'], include: true, channel: 'to' },
        { key: 'client_bcc', emails: ['boss@client.com'], include: true, channel: 'bcc' },
      ],
    })
    expect(r.to).toEqual(['boss@client.com'])
    expect(r.bcc).toEqual([])
  })

  it('an address on both the CC list and the BCC list appears only in CC', () => {
    const r = buildIncidentRecipients({
      autoGroups: [
        { key: 'client_cc', emails: ['regional@client.com'], include: true, channel: 'cc' },
        { key: 'client_bcc', emails: ['regional@client.com'], include: true, channel: 'bcc' },
      ],
    })
    expect(r.cc).toEqual(['regional@client.com'])
    expect(r.bcc).toEqual([])
  })

  it('manual BCC and group BCC merge, deduped case-insensitively', () => {
    const r = buildIncidentRecipients({
      bccRaw: 'Archive@Client.com, extra@client.com',
      autoGroups: [
        { key: 'client_bcc', emails: ['archive@client.com'], include: true, channel: 'bcc' },
      ],
    })
    expect(r.bcc).toEqual(['Archive@Client.com', 'extra@client.com'])
  })
})

describe('normalizeRecipientPrefs — client CC/BCC', () => {
  it('defaults the two new groups to include:true with their fixed channels', () => {
    const p = normalizeRecipientPrefs({})
    expect(p.client_cc).toEqual({ include: true, channel: 'cc' })
    expect(p.client_bcc).toEqual({ include: true, channel: 'bcc' })
  })

  // An existing notification_settings.recipient_prefs row predates these keys.
  // It must normalize forward rather than leaving the groups undefined.
  it('fills the new groups in from a stored three-key prefs row', () => {
    const p = normalizeRecipientPrefs({
      sa_ops: { include: false, channel: 'to' },
      client_recipients: { include: true, channel: 'cc' },
      detachment_email: { include: true, channel: 'to' },
    })
    expect(p.sa_ops.include).toBe(false)
    expect(p.client_cc).toEqual({ include: true, channel: 'cc' })
    expect(p.client_bcc).toEqual({ include: true, channel: 'bcc' })
  })

  // THE PRIVACY GUARD, at the persistence boundary.
  it('clamps a stored channel that would reroute a fixed-channel group', () => {
    const p = normalizeRecipientPrefs({
      client_bcc: { include: true, channel: 'to' },
      client_cc: { include: true, channel: 'bcc' },
    })
    expect(p.client_bcc.channel).toBe('bcc')
    expect(p.client_cc.channel).toBe('cc')
  })

  it('still honours a stored include:false on a fixed-channel group', () => {
    const p = normalizeRecipientPrefs({ client_bcc: { include: false, channel: 'bcc' } })
    expect(p.client_bcc).toEqual({ include: false, channel: 'bcc' })
  })
})

describe('replaying a previous send (resend-to-last-recipients)', () => {
  // The "Resend to these same recipients" button replays the snapshot as manual
  // To/CC/BCC with every auto-group off. If a group could still fold in, the
  // button would silently widen the audience of an email already sent to a client.
  const allOff = [
    g('sa_ops', ['sa@x.ph', 'ops@x.ph'], false),
    g('client_recipients', ['client@y.ph'], false),
    g('client_cc', ['regional@y.ph'], false),
    g('client_bcc', ['archive@y.ph'], false),
    g('detachment_email', ['site@z.ph'], false),
  ]

  it('sends to exactly the snapshot addresses, adding nobody', () => {
    const r = buildIncidentRecipients({
      toRaw: 'was-on-it@x.ph', ccRaw: 'cc-was@x.ph', bccRaw: 'bcc-was@x.ph',
      autoGroups: allOff,
    })
    expect(r).toEqual({ to: ['was-on-it@x.ph'], cc: ['cc-was@x.ph'], bcc: ['bcc-was@x.ph'] })
  })

  it('does not re-add a client contact added to the site since the original send', () => {
    const r = buildIncidentRecipients({ toRaw: 'was-on-it@x.ph', autoGroups: allOff })
    expect(r.to).toEqual(['was-on-it@x.ph'])
    expect(r.cc).toEqual([])
  })

  it('assembleIncidentRecipients honours all-groups-off the same way', () => {
    const r = assembleIncidentRecipients({
      submitterEmail: 'sa@x.ph',
      alwaysToEmails: ['ops@x.ph'],
      clientEmails: ['client@y.ph'],
      clientCcEmails: ['regional@y.ph'],
      clientBccEmails: ['archive@y.ph'],
      detachmentEmail: 'site@z.ph',
      toRaw: 'was-on-it@x.ph',
      groups: {
        sa_ops: { include: false },
        client_recipients: { include: false },
        client_cc: { include: false },
        client_bcc: { include: false },
        detachment_email: { include: false },
      },
    })
    expect(r).toEqual(expect.objectContaining({ to: ['was-on-it@x.ph'], cc: [], bcc: [] }))
  })
})

describe('assembleIncidentRecipients — client CC/BCC', () => {
  it('places the client CC/BCC lists in their channels with defaults', () => {
    const r = assembleIncidentRecipients({
      submitterEmail: 'sa@ew.ph',
      alwaysToEmails: ['ops@ew.ph'],
      clientEmails: ['manager@client.com'],
      clientCcEmails: ['regional@client.com'],
      clientBccEmails: ['archive@client.com'],
      detachmentEmail: null,
    })
    expect(r.to).toEqual(['sa@ew.ph', 'ops@ew.ph', 'manager@client.com'])
    expect(r.cc).toEqual(['regional@client.com'])
    expect(r.bcc).toEqual(['archive@client.com'])
  })

  it('reports the two new groups in groupPrefs with their fixed channels', () => {
    const r = assembleIncidentRecipients({
      alwaysToEmails: [], clientEmails: [],
      clientCcEmails: ['a@b.com'], clientBccEmails: ['c@d.com'],
    })
    expect(r.groupPrefs.client_cc).toEqual({ include: true, channel: 'cc' })
    expect(r.groupPrefs.client_bcc).toEqual({ include: true, channel: 'bcc' })
  })

  it('honours an include:false override on a client CC/BCC group', () => {
    const r = assembleIncidentRecipients({
      alwaysToEmails: [], clientEmails: ['manager@client.com'],
      clientCcEmails: ['regional@client.com'],
      clientBccEmails: ['archive@client.com'],
      groups: { client_bcc: { include: false } },
    })
    expect(r.cc).toEqual(['regional@client.com'])
    expect(r.bcc).toEqual([])
  })

  it('omitted client CC/BCC inputs behave as empty lists', () => {
    const r = assembleIncidentRecipients({
      alwaysToEmails: ['ops@ew.ph'], clientEmails: [],
    })
    expect(r.cc).toEqual([])
    expect(r.bcc).toEqual([])
  })
})

describe('hasClientAudience — CC/BCC-only client contacts', () => {
  // PR #819's bug was client contacts receiving an authed link they cannot
  // open. If the only configured client contact is a CC or BCC address and
  // the caller passes only the resolved TO list, that bug returns silently.
  it('is true when the only client contact is a standing CC address', () => {
    const clientEmails = ['regional@client.com'] // union of all three lists
    expect(hasClientAudience(clientEmails, ['sa@ew.ph'], ['regional@client.com'], [])).toBe(true)
  })

  it('is true when the only client contact is a standing BCC address', () => {
    const clientEmails = ['archive@client.com']
    expect(hasClientAudience(clientEmails, ['sa@ew.ph'], [], ['archive@client.com'])).toBe(true)
  })

  it('is false when the standing BCC group was toggled off, so it never landed', () => {
    const clientEmails = ['archive@client.com']
    expect(hasClientAudience(clientEmails, ['sa@ew.ph'], [], [])).toBe(false)
  })
})
