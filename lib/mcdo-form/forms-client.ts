// Microsoft Forms client for the UIR → McDo auto-send: reads a form's live definition and
// submits one response with a plain server-side fetch (wire protocol proven in
// docs/agent-guide/mcdo-form-sender.md). No cookies, no token, no browser state.
//
// Logging: this module never writes to the console. Answer text, form URLs/ids and reply
// bodies must not reach logs (CLAUDE.md h14).

import type { Answer, FormDefinition, FormQuestion, FormTargetConfig } from './types'

const FORMS_ORIGIN = 'https://forms.office.com'
const SUBMIT_ORIGIN = 'https://forms.guest.usercontent.microsoft'
const DEFAULT_TIMEOUT_MS = 20_000
/** `data.error.code` / submit `error.code` Microsoft uses for "This form is closed." */
const CLOSED_CODE = '5000'

export class TargetNotAllowedError extends Error {
  constructor() {
    super('The McDo form target is only reachable from Production')
    this.name = 'TargetNotAllowedError'
  }
}

export type SubmitOutcome =
  | { kind: 'sent'; responseId: string }
  | { kind: 'rejected'; httpStatus: number }
  | { kind: 'form_closed' }
  | { kind: 'throttled'; httpStatus: number; retryAfterSec: number | null }
  | { kind: 'network_presend'; code: 'dns' | 'refused' | 'connect_timeout' }
  | {
      kind: 'uncertain'
      reason: 'timeout' | 'reset' | 'unparseable_reply' | 'no_response_id' | 'server_error' | 'redirect'
      /** Reply status when a reply arrived (null for timeouts and resets). */
      httpStatus: number | null
    }

export type FetchDefinitionResult =
  | { ok: true; def: FormDefinition }
  | { ok: false; reason: 'closed' | 'not_found' | 'unparseable' | 'http_error'; httpStatus: number | null }

function assertTargetAllowed(cfg: FormTargetConfig): void {
  if (cfg.target === 'mcdo' && process.env.VERCEL_ENV !== 'production') throw new TargetNotAllowedError()
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

function parseJsonString(v: unknown): unknown {
  if (typeof v !== 'string') return null
  return JSON.parse(v) // caller wraps in try
}

function parseQuestion(raw: unknown): FormQuestion | null {
  if (!isObj(raw)) return null
  const id = str(raw.id)
  if (!id) return null
  const infoRaw = raw.questionInfo == null || raw.questionInfo === '' ? {} : parseJsonString(raw.questionInfo)
  const choicesRaw = isObj(infoRaw) && Array.isArray(infoRaw.Choices) ? infoRaw.Choices : []
  const choices: string[] = []
  const branchInfo: Array<string | null> = []
  for (const c of choicesRaw) {
    if (!isObj(c)) return null
    choices.push(typeof c.Description === 'string' ? c.Description : '')
    const target = isObj(c.BranchInfo) ? str(c.BranchInfo.TargetQuestionId) : null
    branchInfo.push(target || null)
  }
  return {
    id,
    title: str(raw.title) ?? '',
    type: str(raw.type) ?? '',
    required: raw.required === true,
    order: typeof raw.order === 'number' ? raw.order : 0,
    choices,
    branchInfo,
  }
}

/** Parse `data.form` of a ResponsePageStartup reply; null when it is not the expected shape. */
function parseForm(form: Obj, formId: string, closedError: boolean): FormDefinition | null {
  const ownerTenantId = str(form.ownerTenantId)
  const ownerId = str(form.ownerId)
  if (!ownerTenantId || !ownerId || !Array.isArray(form.questions)) return null
  const settingsRaw = form.settings == null || form.settings === '' ? {} : parseJsonString(form.settings)
  const settings = isObj(settingsRaw) ? settingsRaw : {}
  const questions: FormQuestion[] = []
  for (const q of form.questions) {
    const parsed = parseQuestion(q)
    if (!parsed) return null
    questions.push(parsed)
  }
  questions.sort((a, b) => a.order - b.order)
  return {
    formId,
    title: str(form.title) ?? '',
    ownerTenantId,
    ownerId,
    isAnonymous: settings.IsAnonymous === true,
    requiresUniqueResponse: settings.RequiresUniqueResponse === true,
    hasCaptcha: form.captcha != null,
    acceptingResponses: str(form.status) === 'Active' && !closedError,
    startDate: str(form.startDate),
    endDate: str(form.endDate),
    questions,
  }
}

/** Read the live form definition. Never throws except `TargetNotAllowedError`. */
export async function fetchFormDefinition(cfg: FormTargetConfig, fetchImpl: typeof fetch = fetch): Promise<FetchDefinitionResult> {
  assertTargetAllowed(cfg)
  const url = `${FORMS_ORIGIN}/handlers/ResponsePageStartup.ashx?id=${encodeURIComponent(cfg.formId)}&mobile=false`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS)
  try {
    const res = await fetchImpl(url, { redirect: 'manual', cache: 'no-store', signal: controller.signal })
    if (res.status === 404) return { ok: false, reason: 'not_found', httpStatus: 404 }
    if (res.status !== 200) return { ok: false, reason: 'http_error', httpStatus: res.status }
    let body: unknown
    try {
      body = JSON.parse(await res.text())
    } catch {
      return { ok: false, reason: 'unparseable', httpStatus: 200 }
    }
    const data = isObj(body) && isObj(body.data) ? body.data : null
    if (!data) return { ok: false, reason: 'unparseable', httpStatus: 200 }
    const error = isObj(data.error) ? data.error : null
    const form = isObj(data.form) ? data.form : null
    // A closed form still answers 200, with data.error and no data.form.
    if (error && String(error.code) === CLOSED_CODE) return { ok: false, reason: 'closed', httpStatus: 200 }
    if (!form) return error ? { ok: false, reason: 'not_found', httpStatus: 200 } : { ok: false, reason: 'unparseable', httpStatus: 200 }
    try {
      const def = parseForm(form, cfg.formId, error != null)
      return def ? { ok: true, def } : { ok: false, reason: 'unparseable', httpStatus: 200 }
    } catch {
      return { ok: false, reason: 'unparseable', httpStatus: 200 }
    }
  } catch {
    return { ok: false, reason: 'http_error', httpStatus: null }
  } finally {
    clearTimeout(timer)
  }
}

/** `Retry-After` as whole seconds from now: a delay in seconds or an HTTP date; null otherwise. */
function retryAfterSeconds(header: string | null): number | null {
  if (!header) return null
  const trimmed = header.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  const when = Date.parse(trimmed)
  if (Number.isNaN(when)) return null
  return Math.max(0, Math.ceil((when - Date.now()) / 1000))
}

function networkOutcome(err: unknown): SubmitOutcome {
  const name = isObj(err) || err instanceof Error ? (err as { name?: unknown }).name : null
  if (name === 'AbortError' || name === 'TimeoutError') return { kind: 'uncertain', reason: 'timeout', httpStatus: null }
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause
  const code = typeof cause?.code === 'string' ? cause.code : typeof (err as { code?: unknown } | null)?.code === 'string' ? (err as { code: string }).code : ''
  // Only failures before any byte could reach Microsoft are safe to retry (`network_presend`).
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { kind: 'network_presend', code: 'dns' }
  if (code === 'ECONNREFUSED') return { kind: 'network_presend', code: 'refused' }
  if (code === 'UND_ERR_CONNECT_TIMEOUT') return { kind: 'network_presend', code: 'connect_timeout' }
  // ECONNRESET, a closed socket and anything unrecognised: the request may have been received.
  return { kind: 'uncertain', reason: 'reset', httpStatus: null }
}

/** Never throws except `TargetNotAllowedError`; every failure is a `SubmitOutcome`. */
export async function submitResponse(
  cfg: FormTargetConfig,
  def: FormDefinition,
  answers: Answer[],
  opts: { startedAtIso: string; submittedAtIso: string; timeoutMs?: number },
  fetchImpl: typeof fetch = fetch,
): Promise<SubmitOutcome> {
  assertTargetAllowed(cfg)
  const url = `${SUBMIT_ORIGIN}/formapi/api/${def.ownerTenantId}/users/${def.ownerId}/forms('${cfg.formId}')/responses`
  const body = JSON.stringify({ startDate: opts.startedAtIso, submitDate: opts.submittedAtIso, answers: JSON.stringify(answers) })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      redirect: 'manual',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body,
      signal: controller.signal,
    })
    return await classifyReply(res)
  } catch (err) {
    return networkOutcome(err)
  } finally {
    clearTimeout(timer)
  }
}

async function classifyReply(res: Response): Promise<SubmitOutcome> {
  const status = res.status
  if (status === 429) return { kind: 'throttled', httpStatus: status, retryAfterSec: retryAfterSeconds(res.headers.get('retry-after')) }
  if (status >= 300 && status < 400) return { kind: 'uncertain', reason: 'redirect', httpStatus: status }
  if (status >= 500) return { kind: 'uncertain', reason: 'server_error', httpStatus: status }

  let parsed: unknown = null
  try {
    parsed = JSON.parse(await res.text())
  } catch {
    parsed = null
  }
  const reply = isObj(parsed) ? parsed : null
  const errorCode = reply && isObj(reply.error) && reply.error.code != null ? String(reply.error.code) : null

  if (status >= 200 && status < 300) {
    if (!reply) return { kind: 'uncertain', reason: 'unparseable_reply', httpStatus: status }
    if (typeof reply.id === 'number' && Number.isInteger(reply.id)) return { kind: 'sent', responseId: String(reply.id) }
    return { kind: 'uncertain', reason: 'no_response_id', httpStatus: status }
  }
  // Proven to store nothing (docs/agent-guide/mcdo-form-sender.md): 400 + JSON error.code, 403 + 5000.
  if (status === 400 && errorCode) return { kind: 'rejected', httpStatus: status }
  if (status === 403 && errorCode === CLOSED_CODE) return { kind: 'form_closed' }
  // Any other 4xx (or a 400/403 without the proven shape) was never observed: don't assume it
  // stored nothing. The reply isn't one we recognise, so `unparseable_reply`.
  return { kind: 'uncertain', reason: 'unparseable_reply', httpStatus: status }
}
