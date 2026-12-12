import { beforeEach, describe, expect, it, vi } from 'vitest'

// sendAugmentationCloseoutSummary's accounting notice (decision 4 of
// 20260925100000): tenant / JRF appended when present, omitted cleanly when
// absent — never flagged as missing (decision 1).

const mocks = vi.hoisted(() => ({
  meta: vi.fn(),
  notifyAdmins: vi.fn(),
}))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: mocks.meta }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: mocks.notifyAdmins }))

import { sendAugmentationCloseoutSummary, sendAugmentationFiledNotice } from '../notify'

function fakeSupabase() {
  const update = vi.fn(() => ({
    eq: () => ({ is: async () => ({ error: null }) }),
  }))
  return { from: () => ({ update }) } as unknown as Parameters<typeof sendAugmentationCloseoutSummary>[0]
}

const baseArgs = {
  idofId: 'idof-1',
  reportId: 'report-1',
  detachmentId: 'det-1',
  detachmentName: 'Store 126',
  matchedDays: 3,
  plannedDays: 5,
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.meta.mockResolvedValue({ enabled: true })
})

describe('sendAugmentationCloseoutSummary', () => {
  it('omits the tenant/JRF tail cleanly when both are absent', async () => {
    await sendAugmentationCloseoutSummary(fakeSupabase(), { ...baseArgs })
    expect(mocks.notifyAdmins).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'Verified 3/5 planned days. Please update billing.' }),
    )
  })

  it('appends the tenant when present, JRF absent', async () => {
    await sendAugmentationCloseoutSummary(fakeSupabase(), { ...baseArgs, tenantName: 'BDO' })
    expect(mocks.notifyAdmins).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'Verified 3/5 planned days. Please update billing. Tenant: BDO.' }),
    )
  })

  it('appends the JRF date when present, tenant absent', async () => {
    await sendAugmentationCloseoutSummary(fakeSupabase(), { ...baseArgs, jrfSignedOn: '2026-09-20' })
    expect(mocks.notifyAdmins).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'Verified 3/5 planned days. Please update billing. JRF signed September 20, 2026.' }),
    )
  })

  it('appends both when present', async () => {
    await sendAugmentationCloseoutSummary(fakeSupabase(), { ...baseArgs, tenantName: 'BDO', jrfSignedOn: '2026-09-20' })
    expect(mocks.notifyAdmins).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'Verified 3/5 planned days. Please update billing. Tenant: BDO. JRF signed September 20, 2026.' }),
    )
  })

  it('treats null the same as absent (no crash, no tail)', async () => {
    await sendAugmentationCloseoutSummary(fakeSupabase(), { ...baseArgs, tenantName: null, jrfSignedOn: null })
    expect(mocks.notifyAdmins).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'Verified 3/5 planned days. Please update billing.' }),
    )
  })

  it('sends nothing when the notification kind is disabled', async () => {
    mocks.meta.mockResolvedValue({ enabled: false })
    await sendAugmentationCloseoutSummary(fakeSupabase(), { ...baseArgs, tenantName: 'BDO' })
    expect(mocks.notifyAdmins).not.toHaveBeenCalled()
  })
})

// sendAugmentationFiledNotice's "filed" notice (P3-4): same tail helper /
// format as the closeout summary above — appended when present, omitted
// cleanly when absent, never "missing".
const filedBaseArgs = {
  reportId: 'report-1',
  detachmentId: 'det-1',
  detachmentName: 'Store 126',
  guardName: 'Juan Dela Cruz',
}

describe('sendAugmentationFiledNotice', () => {
  it('omits the tenant/JRF tail cleanly when both are absent', async () => {
    await sendAugmentationFiledNotice({ ...filedBaseArgs })
    expect(mocks.notifyAdmins).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'Juan Dela Cruz — awaiting approval at Store 126.' }),
    )
  })

  it('appends the tenant when present, JRF absent', async () => {
    await sendAugmentationFiledNotice({ ...filedBaseArgs, tenantName: 'BDO' })
    expect(mocks.notifyAdmins).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'Juan Dela Cruz — awaiting approval at Store 126. Tenant: BDO.' }),
    )
  })

  it('appends the JRF date when present, tenant absent', async () => {
    await sendAugmentationFiledNotice({ ...filedBaseArgs, jrfSignedOn: '2026-09-20' })
    expect(mocks.notifyAdmins).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'Juan Dela Cruz — awaiting approval at Store 126. JRF signed September 20, 2026.' }),
    )
  })

  it('appends both when present', async () => {
    await sendAugmentationFiledNotice({ ...filedBaseArgs, tenantName: 'BDO', jrfSignedOn: '2026-09-20' })
    expect(mocks.notifyAdmins).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'Juan Dela Cruz — awaiting approval at Store 126. Tenant: BDO. JRF signed September 20, 2026.' }),
    )
  })

  it('treats null the same as absent (no crash, no tail)', async () => {
    await sendAugmentationFiledNotice({ ...filedBaseArgs, tenantName: null, jrfSignedOn: null })
    expect(mocks.notifyAdmins).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'Juan Dela Cruz — awaiting approval at Store 126.' }),
    )
  })

  it('sends nothing when the notification kind is disabled', async () => {
    mocks.meta.mockResolvedValue({ enabled: false })
    await sendAugmentationFiledNotice({ ...filedBaseArgs, tenantName: 'BDO' })
    expect(mocks.notifyAdmins).not.toHaveBeenCalled()
  })
})
