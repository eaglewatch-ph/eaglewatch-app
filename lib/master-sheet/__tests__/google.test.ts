import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeJwt, decodeProtectedHeader, exportPKCS8, generateKeyPair } from 'jose'
import { fetchJobSpecsValues, getGoogleAccessToken, JOB_SPECS_TAB } from '../google'
import { MasterSheetAccessError, MasterSheetConfigError, MasterSheetLayoutError } from '../types'

const SA = 'reader@example-project.iam.gserviceaccount.test'
let pem = ''

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

beforeEach(async () => {
  const { privateKey } = await generateKeyPair('RS256', { extractable: true })
  pem = await exportPKCS8(privateKey)
  vi.stubEnv('GOOGLE_SHEETS_SA_EMAIL', SA)
  vi.stubEnv('GOOGLE_SHEETS_SA_PRIVATE_KEY', pem.replace(/\n/g, '\\n')) // Vercel stores the PEM with escaped newlines
  vi.stubEnv('MASTER_SHEET_ID', 'test-sheet-id')
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('google reader', () => {
  it('signs an RS256 JWT with the service account and sends the bearer to the encoded real-title tab range', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    // The literal title Google serves (space, slash, space); deliberately not the constant, so a wrong constant fails here.
    const range = "'Detachment / Job Specs'!A1:C2"
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      if (url.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'tok' })
      if (url.includes('fields=sheets')) return json({ sheets: [{ properties: { title: 'Detachment / Job Specs', gridProperties: { rowCount: 2, columnCount: 3 } } }] })
      return json({ range, values: [['a', 'b'], ['c']] })
    }))
    const values = await fetchJobSpecsValues()
    expect(values).toEqual([['a', 'b'], ['c']])

    const form = new URLSearchParams(String(calls[0].init?.body))
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
    const assertion = form.get('assertion')!
    expect(decodeProtectedHeader(assertion).alg).toBe('RS256')
    const claims = decodeJwt(assertion)
    expect(claims).toMatchObject({ iss: SA, aud: 'https://oauth2.googleapis.com/token', scope: 'https://www.googleapis.com/auth/spreadsheets.readonly' })
    expect((claims.exp as number) - (claims.iat as number)).toBeLessThanOrEqual(3600)

    const get = calls[2]
    expect((get.init?.headers as Record<string, string>).authorization).toBe('Bearer tok')
    expect(get.url).toContain('/values/' + encodeURIComponent(range))
    expect(get.url).toContain(encodeURIComponent("'Detachment / Job Specs'!A1:C2"))
  })

  it('a missing tab fails with a layout error that names the tab (shown to staff, not "Google did not answer")', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'tok' })
      return json({ sheets: [{ properties: { title: 'Detachment  Job Specs', gridProperties: { rowCount: 2, columnCount: 3 } } }] })
    }))
    await expect(fetchJobSpecsValues()).rejects.toThrowError(MasterSheetLayoutError)
    await expect(fetchJobSpecsValues()).rejects.toThrowError(/Detachment \/ Job Specs tab/)
  })

  it('403 from Google throws MasterSheetAccessError mentioning the service-account email', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.startsWith('https://oauth2.googleapis.com/token') ? json({ access_token: 'tok' }) : json({ error: 'nope' }, 403))))
    await expect(fetchJobSpecsValues()).rejects.toThrowError(MasterSheetAccessError)
    await expect(fetchJobSpecsValues()).rejects.toThrowError(new RegExp(SA.replace(/\./g, '\\.')))
  })

  it('a rejected token request says the Google key was rejected', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'invalid_grant' }, 400)))
    await expect(getGoogleAccessToken()).rejects.toThrowError(/Google key rejected/)
  })

  it('a read whose echoed range differs from the request fails (incomplete read)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'tok' })
      if (url.includes('fields=sheets')) return json({ sheets: [{ properties: { title: JOB_SPECS_TAB, gridProperties: { rowCount: 700, columnCount: 3 } } }] })
      return json({ range: `'${JOB_SPECS_TAB}'!A1:C600`, values: [] })
    }))
    await expect(fetchJobSpecsValues()).rejects.toThrowError(/different range/)
    await expect(fetchJobSpecsValues()).rejects.toMatchObject({ kind: 'range-mismatch' })
  })

  // #2576: a Google 5xx is not staff-actionable, so the run saves which step broke instead of a bare "did not answer".
  it('a Google 5xx on the token or the Sheets call carries the step that broke as a fixed kind', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({}, 503)))
    await expect(getGoogleAccessToken()).rejects.toMatchObject({ kind: 'token-http' })
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.startsWith('https://oauth2.googleapis.com/token') ? json({ access_token: 'tok' }) : json({}, 500))))
    await expect(fetchJobSpecsValues()).rejects.toMatchObject({ kind: 'sheets-http' })
    vi.stubGlobal('fetch', vi.fn(async () => json({})))
    await expect(getGoogleAccessToken()).rejects.toMatchObject({ kind: 'token-no-token' })
  })

  it('without MASTER_SHEET_ID the read fails closed as not configured', async () => {
    vi.stubEnv('MASTER_SHEET_ID', '')
    await expect(fetchJobSpecsValues()).rejects.toThrowError(MasterSheetConfigError)
  })
})
