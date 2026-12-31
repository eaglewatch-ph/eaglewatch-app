import { describe, expect, it } from 'vitest'
import type { Event } from '@sentry/nextjs'
import { scrubApplicantRequest } from './scrub-applicant-request'

// Marker values: none of them may be left anywhere in a report from an applicant page.
const NAME = 'MarkerFirstname'
const LAST = 'MarkerLastname'
const CELL = '09001234567'
const CODE = 'MarkerRoomCode'
const KEY = 'MarkerScreenKey'
const TOKEN = 'MarkerPhoneToken'
const SCREEN = 'MarkerScreenToken'
const MARKERS = [NAME, LAST, CELL, CODE, KEY, TOKEN, SCREEN]

const HOST = 'https://ewi.example.test'
const OUTGOING = 'https://db.example.test/rest/v1/lookup'
const QUERY = `?last_name=ilike.${LAST}&cell=eq.${CELL}`
const COOKIE = `theme=dark; ewi_apply=${TOKEN}; ewi_apply_screen=${SCREEN}`

function expectNoMarker(event: Event) {
  const sent = JSON.stringify(event)
  for (const marker of MARKERS) expect(sent).not.toContain(marker)
}

/** What the SDK puts on a server span for a request with these cookies and headers. */
function requestAttributes(path: string) {
  return {
    'url.full': `${HOST}${path}?key=${KEY}`,
    'http.url': `${HOST}${path}?key=${KEY}`,
    'http.target': `${path}?key=${KEY}`,
    'url.query': `key=${KEY}`,
    'http.request.header.cookie.theme': 'dark',
    'http.request.header.cookie.ewi_apply': TOKEN,
    'http.request.header.cookie.ewi_apply_screen': SCREEN,
    'http.request.header.referer': `${HOST}/apply?name=${NAME}`,
    'http.request.header.user_agent': 'TestAgent/1.0',
    'http.response.header.set_cookie.ewi_apply': TOKEN,
    'http.request.body.data': JSON.stringify({ first: NAME, cell: CELL, code: CODE }),
    'http.request.method': 'POST',
  }
}

/** An outgoing lookup by name, as a breadcrumb and as a child span. */
function outgoing() {
  return {
    breadcrumbs: [
      { category: 'http', data: { url: OUTGOING, 'http.method': 'GET', 'http.query': QUERY, status_code: 200 } },
      { category: 'fetch', data: { url: `${OUTGOING}${QUERY}`, method: 'GET' } },
    ],
    spans: [
      {
        span_id: 'b',
        trace_id: 't',
        start_timestamp: 1,
        description: `GET ${OUTGOING}${QUERY}`,
        data: {
          'http.query': QUERY,
          'url.query': QUERY,
          'url.full': `${OUTGOING}${QUERY}`,
          'http.url': `${OUTGOING}${QUERY}`,
          'next.span_name': `fetch GET ${OUTGOING}${QUERY}`,
          'http.method': 'GET',
        },
      },
    ],
  }
}

describe('scrubApplicantRequest', () => {
  it('sends nothing a phone typed or holds from a failing sign-up', () => {
    const path = '/api/public/apply/register'
    const event: Event = {
      transaction: `POST ${path}`,
      request: {
        method: 'POST',
        url: `${HOST}${path}?code=${CODE}`,
        query_string: `code=${CODE}`,
        data: { first: NAME, last: LAST, cell: CELL, code: CODE },
        cookies: { theme: 'dark', ewi_apply: TOKEN },
        headers: { cookie: COOKIE, 'user-agent': 'TestAgent/1.0', referer: `${HOST}/apply?name=${NAME}` },
      },
      contexts: { trace: { trace_id: 't', span_id: 'a', data: requestAttributes(path) } },
      exception: { values: [{ type: 'Error', stacktrace: { frames: [{ vars: { cell: CELL } }] } }] },
      ...outgoing(),
    }

    const sent = scrubApplicantRequest(event)

    expectNoMarker(sent)
    expect(sent.request).toEqual({ method: 'POST', url: `${HOST}${path}`, headers: { 'user-agent': 'TestAgent/1.0' } })
    expect(sent.contexts?.trace?.data).toMatchObject({
      'url.full': `${HOST}${path}`,
      'http.request.header.user_agent': 'TestAgent/1.0',
      'http.request.method': 'POST',
    })
    expect(sent.breadcrumbs?.[0].data).toEqual({ url: OUTGOING, 'http.method': 'GET', status_code: 200 })
    expect(sent.spans?.[0].description).toBe(`GET ${OUTGOING}`)
  })

  // Next reports an action error with the headers and method only: no request URL.
  it.each([
    ['an HR add', { firstName: NAME, lastName: LAST, cell: CELL }],
    ['an interview save', { notes: `${NAME} ${LAST} called from ${CELL}` }],
  ])('sends no action argument from %s by server action', (_label, args) => {
    const path = '/dashboard/admin/human-resources/applicants'
    const event: Event = {
      transaction: `POST ${path}/page`,
      request: { method: 'POST', headers: { cookie: COOKIE }, cookies: { ewi_apply: TOKEN }, data: JSON.stringify([args]) },
      extra: { server_action_result: args, 'server_action_form_data.cell': CELL, __serialized__: args },
      contexts: {
        nextjs: { request_path: `${path}?q=${LAST}`, router_path: `/app${path}/page` },
        'server action': args,
        trace: { trace_id: 't', span_id: 'a', data: { 'server_action_form_data.name': NAME } },
      },
    }

    const sent = scrubApplicantRequest(event)

    expectNoMarker(sent)
    expect(sent.contexts?.nextjs).toEqual({ request_path: path, router_path: `/app${path}/page` })
    expect(sent.request).toEqual({ method: 'POST' })
  })

  it('is covered by the route name alone', () => {
    const sent = scrubApplicantRequest<Event>({
      transaction: 'POST /api/public/apply/number',
      request: { method: 'POST', data: { code: CODE } },
    })

    expectNoMarker(sent)
  })

  it('sends no last name from the status page lookup', () => {
    const event: Event = {
      request: { method: 'POST', url: `${HOST}/api/public/applicant-status`, data: { lastName: LAST, mobile: CELL } },
      transaction: 'POST /api/public/applicant-status',
      ...outgoing(),
    }

    expectNoMarker(scrubApplicantRequest(event))
  })

  it('takes only the two applicant cookies off any other event', () => {
    const build = (): Event => ({
      // Looks like /apply but is another page.
      transaction: 'GET /applyx',
      request: {
        method: 'GET',
        url: `${HOST}/applyx?page=2`,
        query_string: 'page=2',
        data: { keep: 'me' },
        cookies: { theme: 'dark', ewi_apply: TOKEN, ewi_apply_screen: SCREEN },
        headers: { cookie: COOKIE, 'user-agent': 'TestAgent/1.0', accept: '*/*' },
      },
      extra: { id: 'x' },
      breadcrumbs: [{ data: { url: OUTGOING, 'http.query': '?id=eq.1' } }],
      contexts: {
        trace: {
          trace_id: 't',
          span_id: 'a',
          data: {
            'url.query': 'page=2',
            'http.request.header.cookie.theme': 'dark',
            'http.request.header.cookie.ewi_apply': TOKEN,
            'http.request.header.cookie.ewi_apply_screen': SCREEN,
          },
        },
      },
      spans: [{ span_id: 'b', trace_id: 't', start_timestamp: 1, data: { 'http.request.header.cookie': COOKIE } }],
    })

    const sent = scrubApplicantRequest(build())

    expectNoMarker(sent)
    const expected = build()
    expected.request!.cookies = { theme: 'dark' }
    expected.request!.headers!.cookie = 'theme=dark'
    expected.contexts!.trace!.data = { 'url.query': 'page=2', 'http.request.header.cookie.theme': 'dark' }
    expected.spans![0].data = { 'http.request.header.cookie': 'theme=dark' }
    expect(sent).toEqual(expected)
  })

  it('still sends the report, without the risky parts, when an event has an unexpected shape', () => {
    const event = {
      message: 'boom',
      transaction: 'POST /apply',
      request: { data: { first: NAME } },
      breadcrumbs: { not: 'a list', cell: CELL },
    } as unknown as Event

    const sent = scrubApplicantRequest(event)

    expect(sent.message).toBe('boom')
    expectNoMarker(sent)
  })
})
