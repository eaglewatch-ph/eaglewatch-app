import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Settings page reads app_settings through the real getAwolSettings (only the DB client is faked), so a read that
// fails reaches the page the way it does in production. The page is a server component: rendered to static markup.
const read = vi.hoisted(() => ({ result: { data: [] as { key: string; value: string }[] | null, error: null as unknown } }))
const access = vi.hoisted(() => ({ canEdit: true }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({ select: () => ({ in: () => Promise.resolve(read.result) }) }),
  }),
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => access.canEdit }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => async () => {}, noteServerReached: () => false }))
vi.mock('../actions', () => ({ saveAwolSettings: vi.fn() }))

import Page from '../page'

const render = async () => renderToStaticMarkup(await Page())
const saved = [
  { key: 'awol.deployment_officer_name', value: 'Ofc Synthetic' },
  { key: 'awol.hr_manager_name', value: 'Hr Synthetic' },
]

describe('AWOL Settings page', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    read.result = { data: saved, error: null }
    access.canEdit = true
  })

  it('a failed settings read says "Couldn\'t load the AWOL settings" with Retry and shows no form to save', async () => {
    // Without this the page showed an empty form; saving it wrote blank signatory names over the real ones, and every letter printed them blank.
    read.result = { data: null, error: { message: 'boom' } }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the AWOL settings')
    expect(html).toContain('Retry')
    expect(html).not.toContain('<form')
    expect(html).not.toContain('Save Settings')
    expect(console.error).toHaveBeenCalledWith('[awol] settings', expect.anything())
  })

  it('an editor gets the saved values in fields they can change, with a Save button', async () => {
    const html = await render()
    expect(html).toContain('value="Ofc Synthetic"')
    expect(html).toContain('Save Settings')
    expect(html).not.toContain('disabled=""')
  })

  it('a view-only admin sees the values in disabled fields, no Save button and one line saying why', async () => {
    // The server refuses their save, but an editable form still invites typing and ends in a refusal.
    access.canEdit = false
    const html = await render()
    expect(html).toContain('value="Ofc Synthetic"')
    expect(html).not.toContain('Save Settings')
    expect(html).toContain('You can view these settings; only Deployment editors can change them.')
    expect(html).toContain('<fieldset disabled=""')
  })
})
