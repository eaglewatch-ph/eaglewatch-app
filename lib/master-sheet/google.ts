import 'server-only'
import { SignJWT, importPKCS8 } from 'jose'
import { MasterSheetAccessError, MasterSheetConfigError, MasterSheetLayoutError, MasterSheetReadError } from './types'

// Server-only reader for the master sheet's job-specs tab: a service-account JWT (RS256) exchanged for an access token, then the
// Sheets REST API. The sheet id is configuration (MASTER_SHEET_ID), never source; the app never writes to the sheet.

// The tab's real Google title (space, slash, space). The xlsx export drops the "/" (two spaces), so never copy tab names from it.
export const JOB_SPECS_TAB = 'Detachment / Job Specs'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const SHEETS_URL = 'https://sheets.googleapis.com/v4/spreadsheets'
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly'
const KEY_REJECTED = "Google key rejected — check the app's Google key settings"

function env(): { email: string; key: string; sheetId: string } {
  const email = process.env.GOOGLE_SHEETS_SA_EMAIL?.trim()
  const key = process.env.GOOGLE_SHEETS_SA_PRIVATE_KEY?.trim()
  const sheetId = process.env.MASTER_SHEET_ID?.trim()
  if (!sheetId) throw new MasterSheetConfigError()
  if (!email || !key) throw new MasterSheetAccessError('Google key missing — the app has no service account configured for the master sheet.')
  return { email, key: key.replace(/\\n/g, '\n'), sheetId }
}

const shareHint = (email: string) => `Sheet not shared with ${email} — share the sheet with this address as Viewer.`

export async function getGoogleAccessToken(): Promise<string> {
  const { email, key } = env()
  let assertion: string
  try {
    const now = Math.floor(Date.now() / 1000)
    assertion = await new SignJWT({ scope: SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(email)
      .setAudience(TOKEN_URL)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(await importPKCS8(key, 'RS256'))
  } catch {
    throw new MasterSheetAccessError(KEY_REJECTED)
  }
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
  })
  if (!res.ok) {
    if (res.status === 400 || res.status === 401 || res.status === 403) throw new MasterSheetAccessError(KEY_REJECTED)
    throw new MasterSheetReadError('token-http', `Google token request failed (${res.status})`)
  }
  const json = (await res.json()) as { access_token?: string }
  if (!json.access_token) throw new MasterSheetReadError('token-no-token', 'Google token response had no access token')
  return json.access_token
}

function colLetters(n: number): string {
  let s = ''
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s
  return s
}

async function sheetsGet(url: string, token: string, email: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } })
  if (res.status === 401 || res.status === 403 || res.status === 404) throw new MasterSheetAccessError(shareHint(email))
  if (!res.ok) throw new MasterSheetReadError('sheets-http', `Google Sheets read failed (${res.status})`)
  return (await res.json()) as Record<string, unknown>
}

/** The whole tab: asks for its real size first, then requests exactly A1:<lastCol><rowCount> and requires Google to echo that range. */
export async function fetchJobSpecsValues(): Promise<string[][]> {
  const { email, sheetId } = env()
  const token = await getGoogleAccessToken()
  const meta = await sheetsGet(`${SHEETS_URL}/${encodeURIComponent(sheetId)}?fields=sheets(properties(title,gridProperties))`, token, email)
  const sheets = (meta.sheets ?? []) as { properties?: { title?: string; gridProperties?: { rowCount?: number; columnCount?: number } } }[]
  const grid = sheets.find((s) => s.properties?.title === JOB_SPECS_TAB)?.properties?.gridProperties
  if (!grid?.rowCount || !grid?.columnCount) throw new MasterSheetLayoutError([`${JOB_SPECS_TAB} tab`])
  const range = `'${JOB_SPECS_TAB}'!A1:${colLetters(grid.columnCount)}${grid.rowCount}`
  const data = await sheetsGet(`${SHEETS_URL}/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(range)}?valueRenderOption=FORMATTED_VALUE`, token, email)
  if (data.range !== range) throw new MasterSheetReadError('range-mismatch', 'Google returned a different range than requested — the read may be incomplete')
  return ((data.values ?? []) as unknown[][]).map((r) => r.map((c) => (c == null ? '' : String(c))))
}
