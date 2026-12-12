import { describe, it, expect } from 'vitest'
import {
  foldBulkPreview,
  groupAddresses,
  incidentsWithGroup,
  addressSites,
  ownerLinkForAddress,
  type BulkRecipientVariant,
} from './bulk-recipient-preview'
import { normalizeRecipientPrefs, type AutoGroupKey } from './incident-recipients'

const ALL_ON = normalizeRecipientPrefs({})

function variant(
  count: number,
  groups: Partial<Record<AutoGroupKey, string[]>>,
  detachments: { id: string; name: string }[] = [{ id: 'dA', name: 'Site A' }],
): BulkRecipientVariant {
  return {
    count,
    detachments,
    siteCount: detachments.length,
    clientIds: [],
    groups: {
      sa_ops: [], client_recipients: [], client_cc: [], client_bcc: [], detachment_email: [],
      ...groups,
    },
  }
}

describe('groupAddresses', () => {
  it('unions a group across variants and counts the incidents each address covers', () => {
    const variants = [
      variant(3, { client_recipients: ['ops@acme.com', 'gm@acme.com'] }),
      variant(2, { client_recipients: ['ops@acme.com'] }),
    ]
    expect(groupAddresses(variants, 'client_recipients')).toEqual([
      { email: 'ops@acme.com', incidents: 5 },
      { email: 'gm@acme.com', incidents: 3 },
    ])
  })

  it('dedupes case-insensitively, keeping the first spelling', () => {
    const variants = [
      variant(1, { detachment_email: ['Site@Acme.com'] }),
      variant(4, { detachment_email: ['site@acme.com'] }),
    ]
    expect(groupAddresses(variants, 'detachment_email')).toEqual([
      { email: 'Site@Acme.com', incidents: 5 },
    ])
  })

  it('ties break alphabetically', () => {
    const variants = [variant(2, { sa_ops: ['zoe@ew.ph', 'abe@ew.ph'] })]
    expect(groupAddresses(variants, 'sa_ops').map((a) => a.email)).toEqual(['abe@ew.ph', 'zoe@ew.ph'])
  })

  it('empty selection → no addresses', () => {
    expect(groupAddresses([], 'client_cc')).toEqual([])
  })
})

describe('incidentsWithGroup', () => {
  it('counts incidents that have at least one address for the group', () => {
    const variants = [
      variant(3, { client_cc: ['rm@acme.com'] }),
      variant(5, {}),
      variant(2, { client_cc: ['other@beta.com'] }),
    ]
    expect(incidentsWithGroup(variants, 'client_cc')).toBe(5)
    expect(incidentsWithGroup(variants, 'client_bcc')).toBe(0)
  })
})

describe('foldBulkPreview', () => {
  it('counts an address once per incident that reaches it', () => {
    const p = foldBulkPreview({
      variants: [
        variant(3, { sa_ops: ['sa1@ew.ph', 'ops@ew.ph'] }),
        variant(2, { sa_ops: ['sa2@ew.ph', 'ops@ew.ph'] }),
      ],
      prefs: ALL_ON,
    })
    expect(p.totalIncidents).toBe(5)
    expect(p.to).toEqual([
      { email: 'ops@ew.ph', incidents: 5 },
      { email: 'sa1@ew.ph', incidents: 3 },
      { email: 'sa2@ew.ph', incidents: 2 },
    ])
  })

  it('adds the manual To/CC/BCC to every incident in the selection', () => {
    const p = foldBulkPreview({
      variants: [variant(4, { sa_ops: ['sa@ew.ph'] })],
      prefs: ALL_ON,
      toRaw: 'boss@ew.ph',
      ccRaw: 'audit@ew.ph',
      bccRaw: 'archive@ew.ph',
    })
    expect(p.to).toEqual([
      { email: 'boss@ew.ph', incidents: 4 },
      { email: 'sa@ew.ph', incidents: 4 },
    ])
    expect(p.cc).toEqual([{ email: 'audit@ew.ph', incidents: 4 }])
    expect(p.bcc).toEqual([{ email: 'archive@ew.ph', incidents: 4 }])
  })

  it('an unchecked group contributes nothing', () => {
    const p = foldBulkPreview({
      variants: [variant(2, { sa_ops: ['sa@ew.ph'], detachment_email: ['site@acme.com'] })],
      prefs: { ...ALL_ON, detachment_email: { include: false, channel: 'to' } },
    })
    expect(p.to).toEqual([{ email: 'sa@ew.ph', incidents: 2 }])
  })

  it('honours the per-group channel choice', () => {
    const p = foldBulkPreview({
      variants: [variant(2, { sa_ops: ['sa@ew.ph'], client_recipients: ['ops@acme.com'] })],
      prefs: { ...ALL_ON, client_recipients: { include: true, channel: 'cc' } },
    })
    expect(p.to).toEqual([{ email: 'sa@ew.ph', incidents: 2 }])
    expect(p.cc).toEqual([{ email: 'ops@acme.com', incidents: 2 }])
  })

  it('client_cc / client_bcc land in their fixed channels', () => {
    const p = foldBulkPreview({
      variants: [variant(1, { sa_ops: ['sa@ew.ph'], client_cc: ['rm@acme.com'], client_bcc: ['legal@acme.com'] })],
      prefs: ALL_ON,
    })
    expect(p.cc).toEqual([{ email: 'rm@acme.com', incidents: 1 }])
    expect(p.bcc).toEqual([{ email: 'legal@acme.com', incidents: 1 }])
  })

  it('an address can be To on one incident and CC on another — both are reported', () => {
    // Same address arrives via a To-channel group on one variant and via the
    // fixed-CC standing list on another. Union-then-fold would pick one.
    const p = foldBulkPreview({
      variants: [
        variant(3, { sa_ops: ['sa@ew.ph'], client_recipients: ['rm@acme.com'] }),
        variant(2, { sa_ops: ['sa@ew.ph'], client_cc: ['rm@acme.com'] }),
      ],
      prefs: ALL_ON,
    })
    expect(p.to).toEqual([
      { email: 'sa@ew.ph', incidents: 5 },
      { email: 'rm@acme.com', incidents: 3 },
    ])
    expect(p.cc).toEqual([{ email: 'rm@acme.com', incidents: 2 }])
  })

  it('counts incidents whose To folds to empty — the send skips those', () => {
    const p = foldBulkPreview({
      variants: [
        variant(3, { sa_ops: ['sa@ew.ph'] }),
        variant(2, { client_cc: ['rm@acme.com'] }), // CC-only → no To → skipped
        variant(4, {}),                             // nothing on file → skipped
      ],
      prefs: ALL_ON,
    })
    expect(p.totalIncidents).toBe(9)
    expect(p.skipped).toBe(6)
  })

  it('a manual To rescues incidents that have no auto recipients', () => {
    const p = foldBulkPreview({
      variants: [variant(4, {})],
      prefs: ALL_ON,
      toRaw: 'boss@ew.ph',
    })
    expect(p.skipped).toBe(0)
    expect(p.to).toEqual([{ email: 'boss@ew.ph', incidents: 4 }])
  })

  it('To wins over CC and BCC within one incident', () => {
    const p = foldBulkPreview({
      variants: [variant(2, { sa_ops: ['dup@ew.ph'], client_cc: ['dup@ew.ph'], client_bcc: ['dup@ew.ph'] })],
      prefs: ALL_ON,
    })
    expect(p.to).toEqual([{ email: 'dup@ew.ph', incidents: 2 }])
    expect(p.cc).toEqual([])
    expect(p.bcc).toEqual([])
  })

  it('empty selection → empty preview, nothing skipped', () => {
    const p = foldBulkPreview({ variants: [], prefs: ALL_ON })
    expect(p).toEqual({ to: [], cc: [], bcc: [], totalIncidents: 0, skipped: 0 })
  })
})

describe('addressSites', () => {
  const variants: BulkRecipientVariant[] = [
    {
      count: 3, siteCount: 8, clientIds: ['c1'],
      detachments: [{ id: 'd1', name: 'Store 149' }, { id: 'd2', name: 'SM Fairview' }],
      groups: { sa_ops: [], client_recipients: ['ops@mcdo.ph'], client_cc: [], client_bcc: [], detachment_email: [] },
    },
    {
      count: 1, siteCount: 1, clientIds: ['c2'],
      detachments: [{ id: 'd3', name: 'Abiva HQ' }],
      groups: { sa_ops: [], client_recipients: ['ops@mcdo.ph', 'hq@abiva.ph'], client_cc: [], client_bcc: [], detachment_email: [] },
    },
  ]

  it('maps each address (lowercased key) to the sites of every variant carrying it', () => {
    const m = addressSites(variants, 'client_recipients')
    expect(m.get('ops@mcdo.ph')).toEqual({ sites: ['Store 149', 'SM Fairview', 'Abiva HQ'], truncated: true })
    expect(m.get('hq@abiva.ph')).toEqual({ sites: ['Abiva HQ'], truncated: false })
  })

  it('is empty for a group nobody has', () => {
    expect(addressSites(variants, 'client_bcc').size).toBe(0)
  })
})

describe('ownerLinkForAddress', () => {
  const variants: BulkRecipientVariant[] = [
    {
      count: 1, siteCount: 1, clientIds: ['c9'],
      detachments: [{ id: 'd9', name: 'Site Nine' }],
      groups: { sa_ops: ['sa@ew.ph'], client_recipients: ['client@x.ph'], client_cc: [], client_bcc: ['bcc@x.ph'], detachment_email: ['site@x.ph'] },
    },
  ]
  it('resolves client-owned addresses to the client', () => {
    expect(ownerLinkForAddress(variants, 'CLIENT@x.ph')).toEqual({ kind: 'client', id: 'c9' })
    expect(ownerLinkForAddress(variants, 'bcc@x.ph')).toEqual({ kind: 'client', id: 'c9' })
  })
  it('resolves the detachment email to the detachment', () => {
    expect(ownerLinkForAddress(variants, 'site@x.ph')).toEqual({ kind: 'detachment', id: 'd9' })
  })
  it('sa_ops addresses and unknown addresses have no owner link', () => {
    expect(ownerLinkForAddress(variants, 'sa@ew.ph')).toBeNull()
    expect(ownerLinkForAddress(variants, 'nobody@x.ph')).toBeNull()
  })

  it('falls back to the SAME variant\'s detachment when a client group matches but the variant has no client — never a later variant\'s', () => {
    const orphanFirst: BulkRecipientVariant[] = [
      {
        // Orphan site: client_recipients populated from the site's own list, no client_id.
        count: 1, siteCount: 1, clientIds: [],
        detachments: [{ id: 'dX', name: 'Orphan Post' }],
        groups: { sa_ops: [], client_recipients: ['shared@x.ph'], client_cc: [], client_bcc: [], detachment_email: [] },
      },
      {
        // A later, unrelated variant that happens to reuse the same address as ITS detachment_email.
        count: 1, siteCount: 1, clientIds: ['c1'],
        detachments: [{ id: 'dY', name: 'Other Post' }],
        groups: { sa_ops: [], client_recipients: [], client_cc: [], client_bcc: [], detachment_email: ['shared@x.ph'] },
      },
    ]
    expect(ownerLinkForAddress(orphanFirst, 'shared@x.ph')).toEqual({ kind: 'detachment', id: 'dX' })
  })
})
