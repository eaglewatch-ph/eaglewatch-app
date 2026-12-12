#!/usr/bin/env node
// Probe: prove a plain server-side submit to a Microsoft Form (Task 1 of the UIR → McDo
// auto-send plan). TEST TARGET ONLY — refuses any form whose live title lacks "TEST COPY",
// and any host outside the Microsoft Forms allowlist. No cookies, no browser state.
//
// Usage:
//   node scripts/mcdo-form/probe-submit.mjs --form-url "<ResponsePage URL of the TEST copy>" --case ok
// Cases: definition | ok | missing-required | bad-choice | wrong-form | unknown-question
// (the "form not accepting responses" reply = run --case ok after closing the form).
// Prints one JSON object: request summary, HTTP status, reply shape. Synthetic answers only.

const ALLOWED_HOSTS = new Set(['forms.office.com', 'forms.cloud.microsoft', 'forms.microsoft.com'])
const SUBMIT_HOST = 'https://forms.guest.usercontent.microsoft'

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? null : process.argv[i + 1]
}

function fail(message, extra = {}) {
  console.log(JSON.stringify({ ok: false, error: message, ...extra }, null, 2))
  process.exit(1)
}

const formUrl = arg('form-url') ?? process.env.MCDO_TEST_FORM_URL
const probeCase = arg('case') ?? 'definition'
if (!formUrl) fail('missing --form-url (or MCDO_TEST_FORM_URL)')

let parsed
try {
  parsed = new URL(formUrl)
} catch {
  fail('form url does not parse')
}
if (parsed.protocol !== 'https:' || !ALLOWED_HOSTS.has(parsed.hostname)) fail('form url must be https on a Microsoft Forms host')
const formId = parsed.searchParams.get('id')
if (!formId) fail('form url has no id parameter')

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase()

async function getDefinition(id) {
  const url = `https://forms.office.com/handlers/ResponsePageStartup.ashx?id=${encodeURIComponent(id)}&mobile=false`
  const res = await fetch(url, { redirect: 'manual', cache: 'no-store' })
  const text = await res.text()
  let form = null
  try {
    form = JSON.parse(text)?.data?.form ?? null
  } catch {
    form = null
  }
  return { status: res.status, form, bodyStart: form ? null : text.slice(0, 200) }
}

// --def-file <saved ResponsePageStartup JSON>: submit even when the live GET refuses (e.g. a
// closed form answers the GET with data.error code 5000), to capture the submit reply.
const defFile = arg('def-file')
let def = await getDefinition(formId)
if (!def.form && defFile) {
  const { readFileSync } = await import('node:fs')
  const saved = JSON.parse(readFileSync(defFile, 'utf8'))?.data?.form ?? null
  if (saved?.id !== formId) fail('--def-file is not this form')
  console.error(JSON.stringify({ liveDefinition: { status: def.status, bodyStart: def.bodyStart }, usingSavedDefinition: true }))
  def = { status: def.status, form: saved, bodyStart: null }
}
if (!def.form) fail('definition GET returned no form', { status: def.status, bodyStart: def.bodyStart })
const form = def.form
if (!String(form.title).includes('TEST COPY')) fail('refusing: live form title does not contain "TEST COPY" (test target only)')

const questions = form.questions.map((q) => {
  const info = JSON.parse(q.questionInfo || '{}')
  return { id: q.id, title: q.title, type: q.type, required: q.required, order: q.order, choices: (info.Choices || []).map((c) => c.Description) }
})
const byTitle = (start) => {
  const hit = questions.find((q) => norm(q.title).startsWith(norm(start)))
  if (!hit) fail(`question not found: ${start}`)
  return hit
}
const choice = (q, startsWith) => {
  const hit = q.choices.find((c) => norm(c).startsWith(norm(startsWith)))
  if (!hit) fail(`choice not found on "${q.title}": ${startsWith}`)
  return hit // byte-exact live text
}

const settings = JSON.parse(form.settings || '{}')
const summary = {
  title: form.title,
  status: form.status,
  questions: questions.length,
  isAnonymous: settings.IsAnonymous ?? null,
  requiresUniqueResponse: settings.RequiresUniqueResponse ?? null,
  ownerTenantId: form.ownerTenantId,
  ownerId: form.ownerId,
}
if (probeCase === 'definition') {
  console.log(JSON.stringify({ ok: true, case: probeCase, definitionStatus: def.status, form: summary }, null, 2))
  process.exit(0)
}

const tag = `PROBE ${new Date().toISOString()}`
const colour = byTitle('COLOR CODE OF THE INCIDENT')
const rro = byTitle('Restaurant Regional Organization')
const southPc = byTitle('SOUTH RRO PROFIT CENTER')
const blueType = byTitle('TYPE OF CODE BLUE')
const answers = [
  [byTitle('DATE REPORTED'), '2026-11-12'],
  [rro, choice(rro, 'South RRO')],
  [southPc, choice(southPc, 'PC KELLY')],
  [byTitle('STORE NUMBER'), '99998'],
  [byTitle('STORE NAME'), 'TEST STORE (EagleWatch server probe)'],
  [colour, choice(colour, 'CODE BLUE')],
  [blueType, choice(blueType, 'Earthquake')],
  [byTitle('Who are the persons'), 'N/A'],
  [byTitle('When did it happened'), 'November 12, 2026 5:10 PM — TEST server probe'],
  [byTitle('Where did it happen'), `TEST - synthetic server probe, please ignore (${tag})`],
  [byTitle('Why did it happen'), 'N/A'],
  [byTitle('What happened'), `TEST - synthetic server probe, please ignore (${tag})`],
  [byTitle('How did it happen'), 'N/A'],
  [byTitle('NAME OF THE RESTAURANT GENERAL MANAGER'), 'TEST RGM'],
  [byTitle('NAME OF THE STORE MANAGER OR SECURITY AGENCY'), choice(byTitle('NAME OF THE STORE MANAGER OR SECURITY AGENCY'), 'EAGLEWATCH')],
  [byTitle('REPORTED BY'), 'SG TEST PROBE'],
  [byTitle('STATUS OF INCIDENT'), choice(byTitle('STATUS OF INCIDENT'), 'FOR FOLLOW-UP')],
].map(([q, value]) => ({ questionId: q.id, answer1: value }))

let postFormId = formId
let wire = answers
if (probeCase === 'missing-required') wire = answers.filter((a) => a.questionId !== byTitle('STATUS OF INCIDENT').id)
else if (probeCase === 'bad-choice') wire = answers.map((a) => (a.questionId === byTitle('STATUS OF INCIDENT').id ? { ...a, answer1: 'NOT A REAL CHOICE' } : a))
else if (probeCase === 'unknown-question') wire = [...answers, { questionId: 'r00000000000000000000000000000000', answer1: 'x' }]
else if (probeCase === 'wrong-form') postFormId = formId.slice(0, -6) + 'AAAA' + formId.slice(-2)
else if (probeCase !== 'ok') fail(`unknown case: ${probeCase}`)

const now = new Date()
const body = {
  startDate: new Date(now.getTime() - 60_000).toISOString(),
  submitDate: now.toISOString(),
  answers: JSON.stringify(wire),
}
const submitUrl = `${SUBMIT_HOST}/formapi/api/${form.ownerTenantId}/users/${form.ownerId}/forms('${postFormId}')/responses`
const started = Date.now()
let res
try {
  res = await fetch(submitUrl, {
    method: 'POST',
    redirect: 'manual',
    cache: 'no-store',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  })
} catch (err) {
  fail('network error', { code: err?.cause?.code ?? null, name: err?.name ?? null })
}
const replyText = await res.text()
let reply = null
try {
  reply = JSON.parse(replyText)
} catch {
  reply = null
}
console.log(
  JSON.stringify(
    {
      ok: res.status >= 200 && res.status < 300,
      case: probeCase,
      tag,
      form: summary,
      answersSent: wire.length,
      httpStatus: res.status,
      ms: Date.now() - started,
      replyContentType: res.headers.get('content-type'),
      retryAfter: res.headers.get('retry-after'),
      location: res.headers.get('location'),
      replyKeys: reply && typeof reply === 'object' ? Object.keys(reply) : null,
      responseId: reply?.id ?? null,
      replyError: reply?.error ? { code: reply.error.code ?? null, message: String(reply.error.message ?? '').slice(0, 300) } : null,
      replyStart: reply ? null : replyText.slice(0, 300),
    },
    null,
    2,
  ),
)
